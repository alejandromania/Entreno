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
    CREATE TABLE IF NOT EXISTS garmin_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      sincronizado_en TEXT NOT NULL
    )
  `);
}

const app = express();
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

// --- Garmin Connect (API personal de Garmin, solo lectura) ---
// La clave se guarda SOLO como variable de entorno en Render: GARMIN_PERSONAL_API_KEY
const GARMIN_KEY = process.env.GARMIN_PERSONAL_API_KEY || "";
const GARMIN_BASE = "https://personal.connectapi.garmin.com";

async function garminToken() {
  const r = await fetch(
    GARMIN_BASE + "/personalapitoken-service/personal-api/personal-api-key/token",
    { method: "POST", headers: { Authorization: "ApiKey " + GARMIN_KEY } }
  );
  if (!r.ok) throw new Error("Garmin rechazó la clave (HTTP " + r.status + ")");
  const txt = (await r.text()).trim();
  try {
    const j = JSON.parse(txt);
    if (typeof j === "string") return j;
    return j.access_token || j.token || j.accessToken || txt;
  } catch (_) {
    return txt.replace(/^"|"$/g, "");
  }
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
  if (!r.ok) throw new Error("Garmin no dio las actividades (HTTP " + r.status + ")");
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
    // La primera vez (tabla vacía) trae el historial; después solo lo reciente.
    const n = await db.execute("SELECT COUNT(*) AS n FROM garmin_actividades");
    const vacia = Number(n.rows[0].n) === 0;
    const pedido = parseInt(req.query.limit, 10);
    const limite = Math.min(Math.max(pedido || (vacia ? 400 : 40), 1), 1000);
    const r = await garminSincronizar(limite);
    res.json(Object.assign({ ok: true }, r));
  } catch (e) {
    console.error("[garmin]", e.message);
    res.status(502).json({ ok: false, error: e.message });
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
