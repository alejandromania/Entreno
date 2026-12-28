require("dotenv").config();
const path = require("path");
const express = require("express");
const { createClient } = require("@libsql/client");

const PORT = process.env.PORT || 3000;
const APP_PASSWORD = process.env.APP_PASSWORD || "";

if (!APP_PASSWORD) {
  console.warn(
    "[aviso] No has definido APP_PASSWORD en el entorno. La app quedará sin protección por contraseña."
  );
}

// Base de datos: usa Turso (libSQL remoto) si hay credenciales, si no un
// archivo SQLite local (útil solo para desarrollo/pruebas en tu máquina).
const dbUrl = process.env.TURSO_DATABASE_URL || "file:local.db";
const dbAuthToken = process.env.TURSO_AUTH_TOKEN;
const db = createClient(
  dbAuthToken ? { url: dbUrl, authToken: dbAuthToken } : { url: dbUrl }
);

async function initDb() {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS estado (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      datos TEXT NOT NULL,
      actualizado_en TEXT NOT NULL
    )
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS garmin_actividades (
      id TEXT PRIMARY KEY,
      fecha TEXT NOT NULL,
      tipo TEXT NOT NULL,
      min REAL NOT NULL,
      km REAL NOT NULL,
      nombre TEXT
    )
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS fotos (
      id TEXT PRIMARY KEY,
      mes TEXT NOT NULL,
      fecha TEXT NOT NULL,
      img TEXT NOT NULL,
      mini TEXT NOT NULL
    )
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS garmin_token (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      token TEXT,
      hasta INTEGER NOT NULL DEFAULT 0,
      bloqueado_hasta INTEGER NOT NULL DEFAULT 0
    )
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS garmin_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      sincronizado_en TEXT NOT NULL
    )
  `);
}

const app = express();
// Las fotos son pesadas: esta ruta admite cuerpos mayores. Va ANTES del límite general.
app.use("/api/fotos", express.json({ limit: "8mb" }));
app.use(express.json({ limit: "2mb" }));

// --- Auth muy simple: una única contraseña compartida (app de un solo usuario) ---
function requireAuth(req, res, next) {
  if (!APP_PASSWORD) return next(); // sin contraseña configurada, no se protege
  const header = req.get("x-app-password") || "";
  if (header === APP_PASSWORD) return next();
  return res.status(401).json({ error: "contraseña incorrecta" });
}

app.post("/api/login", (req, res) => {
  const { password } = req.body || {};
  if (!APP_PASSWORD || password === APP_PASSWORD) {
    return res.json({ ok: true });
  }
  return res.status(401).json({ ok: false, error: "contraseña incorrecta" });
});

app.get("/api/state", requireAuth, async (req, res) => {
  try {
    const r = await db.execute("SELECT datos, actualizado_en FROM estado WHERE id = 1");
    if (!r.rows.length) return res.json({ datos: null, actualizado_en: null });
    const row = r.rows[0];
    res.json({ datos: JSON.parse(row.datos), actualizado_en: row.actualizado_en });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "error leyendo el estado" });
  }
});

app.put("/api/state", requireAuth, async (req, res) => {
  try {
    const datos = JSON.stringify(req.body || {});
    const ahora = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO estado (id, datos, actualizado_en) VALUES (1, ?, ?)
            ON CONFLICT(id) DO UPDATE SET datos = excluded.datos, actualizado_en = excluded.actualizado_en`,
      args: [datos, ahora],
    });
    res.json({ ok: true, actualizado_en: ahora });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "error guardando el estado" });
  }
});

// --- Fotos del físico: una por mes (id = "AAAA-MM"), guardadas como JPEG en base64 ---
app.get("/api/fotos", requireAuth, async (req, res) => {
  try {
    const r = await db.execute("SELECT id, mes, fecha, mini FROM fotos ORDER BY mes");
    res.json({ fotos: r.rows.map((x) => ({ id: x.id, mes: x.mes, fecha: x.fecha, mini: x.mini })) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "error leyendo las fotos" });
  }
});

app.get("/api/fotos/:id", requireAuth, async (req, res) => {
  try {
    const r = await db.execute({ sql: "SELECT img FROM fotos WHERE id = ?", args: [req.params.id] });
    if (!r.rows.length) return res.status(404).json({ error: "no existe" });
    res.json({ img: r.rows[0].img });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "error leyendo la foto" });
  }
});

app.put("/api/fotos/:id", requireAuth, async (req, res) => {
  const { fecha, img, mini } = req.body || {};
  const id = req.params.id;
  const jpeg = (x, max) => typeof x === "string" && x.startsWith("data:image/jpeg;base64,") && x.length < max;
  if (!/^\d{4}-\d{2}$/.test(id) || !/^\d{4}-\d{2}-\d{2}$/.test(fecha || "") || fecha.slice(0, 7) !== id)
    return res.status(400).json({ error: "mes o fecha no válidos" });
  if (!jpeg(img, 4_000_000) || !jpeg(mini, 300_000))
    return res.status(400).json({ error: "imagen no válida o demasiado grande" });
  try {
    await db.execute({
      sql: `INSERT INTO fotos (id, mes, fecha, img, mini) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET fecha = excluded.fecha, img = excluded.img, mini = excluded.mini`,
      args: [id, id, fecha, img, mini],
    });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "error guardando la foto" });
  }
});

app.delete("/api/fotos/:id", requireAuth, async (req, res) => {
  try {
    await db.execute({ sql: "DELETE FROM fotos WHERE id = ?", args: [req.params.id] });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "error borrando la foto" });
  }
});

// --- Garmin Connect (API personal de Garmin, solo lectura) ---
// La clave se guarda SOLO como variable de entorno en Render: GARMIN_PERSONAL_API_KEY
const GARMIN_KEY = process.env.GARMIN_PERSONAL_API_KEY || "";
const GARMIN_BASE = "https://personal.connectapi.garmin.com";

// Garmin limita MUY poco las peticiones de token (hay casos de ~5 al día, y los intentos
// rechazados también cuentan). Por eso el token (válido 24 h) y los bloqueos se guardan en la
// base de datos: así sobreviven a que Render se apague y se vuelva a encender.
const MIN_ENTRE_SYNC_MIN = Number(process.env.GARMIN_MIN_INTERVALO_MIN || 60);

async function estadoToken() {
  const r = await db.execute("SELECT token, hasta, bloqueado_hasta FROM garmin_token WHERE id = 1");
  const x = r.rows[0] || {};
  return { token: x.token || null, hasta: Number(x.hasta || 0), bloqueado: Number(x.bloqueado_hasta || 0) };
}
async function guardarEstadoToken(token, hasta, bloqueado) {
  await db.execute({
    sql: `INSERT INTO garmin_token (id, token, hasta, bloqueado_hasta) VALUES (1, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET token = excluded.token, hasta = excluded.hasta,
            bloqueado_hasta = excluded.bloqueado_hasta`,
    args: [token, hasta, bloqueado],
  });
}
function textoEspera(ms) {
  const min = Math.ceil(ms / 60000);
  return min >= 120 ? "unas " + Math.round(min / 60) + " horas" : min + " min";
}
function errorBloqueo(hasta) {
  const e = new Error("Garmin nos ha frenado por demasiadas peticiones. Se volverá a intentar en " + textoEspera(hasta - Date.now()) + ".");
  e.status = 429;
  return e;
}

async function garminToken() {
  const est = await estadoToken();
  if (est.token && est.hasta > Date.now()) return est.token;
  if (est.bloqueado > Date.now()) throw errorBloqueo(est.bloqueado);
  const r = await fetch(
    GARMIN_BASE + "/personalapitoken-service/personal-api/personal-api-key/token",
    { method: "POST", headers: { Authorization: "ApiKey " + GARMIN_KEY } }
  );
  if (r.status === 429) {
    let seg = 0;
    try { seg = Number((await r.json()).retryInSeconds) || 0; } catch (_) {}
    // Si Garmin no dice cuánto (o dice -1), esperamos 24 h para no seguir gastando intentos.
    const espera = seg > 0 ? seg * 1000 : 24 * 3600 * 1000;
    const hasta = Date.now() + espera;
    await guardarEstadoToken(null, 0, hasta);
    throw errorBloqueo(hasta);
  }
  if (r.status === 401 || r.status === 403)
    throw new Error("Garmin rechazó la clave (HTTP " + r.status + "). Revisa GARMIN_PERSONAL_API_KEY en Render.");
  if (!r.ok) throw new Error("Garmin falló al pedir el token (HTTP " + r.status + ")");
  const txt = (await r.text()).trim();
  let token;
  try {
    const j = JSON.parse(txt);
    token = typeof j === "string" ? j : j.access_token || j.token || j.accessToken || txt;
  } catch (_) {
    token = txt.replace(/^"|"$/g, "");
  }
  await guardarEstadoToken(token, Date.now() + 23 * 3600 * 1000, 0);
  return token;
}

// Tipos de Garmin -> tipos de la app. Lo que no esté aquí (fuerza, yoga, caminar...) se ignora.
function tipoApp(k) {
  k = String(k || "").toLowerCase();
  if (k.includes("running") || k === "virtual_run") return "Correr";
  if (k.includes("cycling") || k.includes("biking") || k === "e_bike_fitness") return "Bici";
  if (k.includes("elliptical")) return "Elíptica";
  return null;
}

async function garminPedir(token, inicio, n) {
  const r = await fetch(
    GARMIN_BASE + "/activitylist-service/activities/search/activities?start=" + inicio + "&limit=" + n,
    { headers: { Authorization: "Bearer " + token } }
  );
  if (!r.ok) {
    if (r.status === 401) await guardarEstadoToken(null, 0, 0); // token caducado: se pedirá otro la próxima vez
    throw new Error("Garmin falló al pedir las actividades (HTTP " + r.status + ")");
  }
  const j = await r.json();
  return Array.isArray(j) ? j : j.activityList || j.activities || [];
}

async function garminSincronizar(limite) {
  const token = await garminToken();
  const actividades = [];
  for (let inicio = 0; inicio < limite; inicio += 100) {
    const lote = await garminPedir(token, inicio, Math.min(100, limite - inicio));
    actividades.push(...lote);
    if (lote.length < Math.min(100, limite - inicio)) break;
  }
  let guardadas = 0;
  for (const a of actividades) {
    const tipo = tipoApp(a.activityType && a.activityType.typeKey);
    if (!tipo || a.activityId == null) continue;
    const inicio = String(a.startTimeLocal || "").replace(" ", "T");
    if (inicio.length < 10) continue;
    const min = Math.round((Number(a.duration) || 0) / 60);
    const km = Math.round(((Number(a.distance) || 0) / 1000) * 100) / 100;
    if (!min && !km) continue;
    await db.execute({
      sql: `INSERT INTO garmin_actividades (id, fecha, tipo, min, km, nombre) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET fecha = excluded.fecha, tipo = excluded.tipo,
              min = excluded.min, km = excluded.km, nombre = excluded.nombre`,
      args: ["g" + a.activityId, inicio, tipo, min, km, a.activityName || null],
    });
    guardadas++;
  }
  const ahora = new Date().toISOString();
  await db.execute({
    sql: `INSERT INTO garmin_meta (id, sincronizado_en) VALUES (1, ?)
          ON CONFLICT(id) DO UPDATE SET sincronizado_en = excluded.sincronizado_en`,
    args: [ahora],
  });
  return { vistas: actividades.length, guardadas, sincronizado_en: ahora };
}

app.get("/api/garmin", requireAuth, async (req, res) => {
  try {
    const a = await db.execute("SELECT id, fecha, tipo, min, km, nombre FROM garmin_actividades ORDER BY fecha");
    const m = await db.execute("SELECT sincronizado_en FROM garmin_meta WHERE id = 1");
    res.json({
      configurado: !!GARMIN_KEY,
      sincronizado_en: m.rows.length ? m.rows[0].sincronizado_en : null,
      actividades: a.rows.map((r) => ({
        id: r.id, fecha: r.fecha, tipo: r.tipo, min: Number(r.min), km: Number(r.km), nombre: r.nombre,
      })),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "error leyendo Garmin" });
  }
});

app.post("/api/garmin/sync", requireAuth, async (req, res) => {
  if (!GARMIN_KEY) return res.status(400).json({ error: "falta GARMIN_PERSONAL_API_KEY en el servidor" });
  try {
    const est = await estadoToken();
    if (est.bloqueado > Date.now()) throw errorBloqueo(est.bloqueado);
    // Para no gastar el cupo de Garmin: si se sincronizó hace poco, no se vuelve a llamar.
    const m = await db.execute("SELECT sincronizado_en FROM garmin_meta WHERE id = 1");
    if (m.rows.length && Date.now() - new Date(m.rows[0].sincronizado_en).getTime() < MIN_ENTRE_SYNC_MIN * 60000)
      return res.json({ ok: true, omitida: true, sincronizado_en: m.rows[0].sincronizado_en });
    // La primera vez (tabla vacía) trae el historial; después solo lo reciente.
    const n = await db.execute("SELECT COUNT(*) AS n FROM garmin_actividades");
    const vacia = Number(n.rows[0].n) === 0;
    const pedido = parseInt(req.query.limit, 10);
    const limite = Math.min(Math.max(pedido || (vacia ? 400 : 40), 1), 1000);
    const r = await garminSincronizar(limite);
    res.json(Object.assign({ ok: true }, r));
  } catch (e) {
    console.error("[garmin]", e.message);
    res.status(e.status === 429 ? 429 : 502).json({ ok: false, error: e.message });
  }
});

app.use(express.static(path.join(__dirname, "public")));

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Entreno escuchando en http://localhost:${PORT}`);
    });
  })
  .catch((e) => {
    console.error("No se pudo inicializar la base de datos:", e);
    process.exit(1);
  });
