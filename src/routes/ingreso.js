// Ingreso con Google (y luego otros proveedores) a través de Diwilo — versión de Citas (un usuario por negocio).
//  · Diwilo llama por el service binding a POST /api/platform/ingreso-externo { proveedor, sub, email, email_verificado, asociar }
//    y recibe { token }: pase de un solo uso (2 min). Luego el navegador llega a GET /api/auth/externo?t=… → sesión → /<slug>.
//  · Si el mismo correo está en varios negocios, entra al primero (por nombre); para fijar uno, se asocia Google desde ese negocio.
//  · Asociar: POST /api/auth/externo/asociar (con sesión) → { url } a Diwilo con &asociar=<pase>.
// Tablas: ingreso_pases, usuarios_proveedores (migración 0037).
import { all, first, run, nowIso } from "../lib/db.js";
import { json, error, readJson } from "../lib/http.js";
import { createSession, getCookie, sessionCookie, SESSION_COOKIE_NAME, requirePlatform } from "../lib/auth.js";
import { randomToken, sha256Hex } from "../lib/password.js";

const PROVEEDORES = { google: "Google" };
async function crearPase(env, userId, tipo, minutos = 2) {
  const token = randomToken();
  await run(env, "DELETE FROM ingreso_pases WHERE expira < ?", Date.now());
  await run(env, "INSERT INTO ingreso_pases (hash, user_id, tipo, expira) VALUES (?, ?, ?, ?)", await sha256Hex(token), userId, tipo, Date.now() + minutos * 60000);
  return token;
}
async function usarPase(env, token, tipo) {
  if (!/^[a-f0-9]{40,64}$/.test(String(token || ""))) return null;
  const h = await sha256Hex(token), p = await first(env, "SELECT * FROM ingreso_pases WHERE hash = ? AND tipo = ?", h, tipo);
  if (!p) return null;
  await run(env, "DELETE FROM ingreso_pases WHERE hash = ?", h);
  return p.expira >= Date.now() ? p.user_id : null;
}
async function sesion(request, env) {
  const t = getCookie(request, SESSION_COOKIE_NAME);
  return t ? first(env, "SELECT s.user_id, s.business_id FROM sessions s WHERE s.id = ? AND s.expires_at > ?", t, nowIso()) : null;
}
const csrf = (request) => request.method === "GET" || request.headers.get("x-app") === "1";

export function registerIngreso(router) {
  router.post("/api/platform/ingreso-externo", async (request, env) => {
    const denied = await requirePlatform(request); if (denied) return denied;
    const b = await readJson(request);
    const prov = String(b.proveedor || ""), sub = String(b.sub || "").slice(0, 200), email = String(b.email || "").trim().toLowerCase();
    if (!PROVEEDORES[prov] || !sub) return error("Datos de ingreso incompletos", 400);
    let userId = null;
    if (b.asociar) {
      userId = await usarPase(env, b.asociar, "asociar");
      if (!userId) return error("El enlace para asociar venció. Vuelve a la app y toca otra vez «Asociar Google».", 400);
      const otro = await first(env, "SELECT user_id FROM usuarios_proveedores WHERE proveedor = ? AND sub = ?", prov, sub);
      if (otro && otro.user_id !== userId) return error(`Esa cuenta de ${PROVEEDORES[prov]} ya está asociada a otro usuario.`, 409);
    } else {
      userId = (await first(env, "SELECT user_id FROM usuarios_proveedores WHERE proveedor = ? AND sub = ?", prov, sub))?.user_id || null;
      if (!userId && email && b.email_verificado) userId = (await first(env, `SELECT u.id FROM users u JOIN businesses b ON b.id = u.business_id AND b.archived_at IS NULL
        WHERE u.email = ? ORDER BY b.name LIMIT 1`, email))?.id || null;
      if (!userId) return error(`No hay una cuenta en esta app con ${email || "ese correo"}. Entra con tu correo y contraseña y asocia Google desde el menú de tu usuario, o pide que te inviten.`, 404);
    }
    const u = await first(env, "SELECT id, pin_hash FROM users WHERE id = ?", userId);
    if (!u) return error("Usuario no encontrado", 404);
    if (!u.pin_hash) return error("Primero abre el enlace de invitación que te enviaron y crea tu contraseña; después ya puedes entrar con Google.", 409);
    await run(env, `INSERT INTO usuarios_proveedores (proveedor, sub, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(proveedor, sub) DO UPDATE SET user_id = excluded.user_id, email = excluded.email`, prov, sub, userId, email || null, Date.now());
    return json({ token: await crearPase(env, userId, "entrar") });
  });

  router.get("/api/auth/externo", async (request, env) => {
    const url = new URL(request.url), userId = await usarPase(env, url.searchParams.get("t"), "entrar");
    const u = userId && await first(env, "SELECT u.id, u.business_id, b.slug FROM users u JOIN businesses b ON b.id = u.business_id AND b.archived_at IS NULL WHERE u.id = ?", userId);
    if (!u) return new Response(null, { status: 302, headers: { location: "/#ingreso=vencido", "cache-control": "no-store" } });
    const token = await createSession(env, u.id, u.business_id);
    return new Response(null, { status: 302, headers: { location: `/${u.slug}`, "set-cookie": sessionCookie(token), "cache-control": "no-store" } });
  });

  router.post("/api/auth/externo/asociar", async (request, env) => {
    const s = await sesion(request, env); if (!s) return error("Inicia sesión", 401); if (!csrf(request)) return error("Solicitud no permitida", 403);
    const prov = String((await readJson(request).catch(() => ({}))).proveedor || "google");
    if (!PROVEEDORES[prov]) return error("Proveedor no válido", 400);
    const pase = await crearPase(env, s.user_id, "asociar", 10);
    return json({ url: `${env.DIWILO_URL || "https://diwilo.com"}/ingreso/${prov}?app=${encodeURIComponent(env.DIWILO_APP || "")}&asociar=${pase}` });
  });
  router.get("/api/auth/externo/cuentas", async (request, env) => {
    const s = await sesion(request, env); if (!s) return error("Inicia sesión", 401);
    return json({ rows: await all(env, "SELECT proveedor, email, created_at FROM usuarios_proveedores WHERE user_id = ? ORDER BY created_at", s.user_id),
      entrar: env.DIWILO_APP ? `${env.DIWILO_URL || "https://diwilo.com"}/ingreso/google?app=${encodeURIComponent(env.DIWILO_APP)}` : null });
  });
  router.delete("/api/auth/externo/cuentas/:proveedor", async (request, env, ctx) => {
    const s = await sesion(request, env); if (!s) return error("Inicia sesión", 401); if (!csrf(request)) return error("Solicitud no permitida", 403);
    await run(env, "DELETE FROM usuarios_proveedores WHERE user_id = ? AND proveedor = ?", s.user_id, ctx.params.proveedor);
    return json({ ok: true });
  });
}
