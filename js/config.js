// Configuración pública.
//
// La "publishable key" es pública por diseño; la seguridad real vive en las
// políticas RLS del esquema `connectalive` (ver supabase/migrations/).
// Comparte proyecto con Smartagent, Cancha y Market: cada app en su esquema.

export const SUPABASE_URL = "https://bckgumchkzlvbgcxjpwi.supabase.co";
export const SUPABASE_ANON_KEY = "sb_publishable_KGkAIOF6DhAK_O-YhA6phw_neDlCsBm";

// Nombre del esquema donde vive TODO lo de esta app.
export const APP_SCHEMA = "connectalive";

// Bucket de Storage (privado): archivos de la clase (<sala>/…), PDFs de la
// clase (presentaciones/<sala>/…) y PDFs de la presentación libre
// (libres/<usuario>/<código>/…). Políticas en supabase/migrations/.
export const STORAGE_BUCKET = "connectalive";

// La dirección que se comparte en enlaces y correos. En la web es la misma
// página; la app Lite la cambia al armarse (ahí la página vive en el teléfono).
export const ORIGEN_WEB = location.origin;

// Endpoint local de la función que emite el JWT de LiveKit.
export const TOKEN_ENDPOINT = "/.netlify/functions/token";

// Endpoint local de la función que sube/baja permisos en LiveKit al vuelo.
// (dar/quitar voz a un oyente sin que se reconecte).
export const PERMISO_ENDPOINT = "/.netlify/functions/permiso";
