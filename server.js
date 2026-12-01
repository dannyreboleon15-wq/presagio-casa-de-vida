const express = require("express");
const path = require("path");
const crypto = require("crypto");
const XLSX = require("xlsx");

const app = express();
const PORT = process.env.PORT || 3000;
const CLAVE_ADMIN = "iglesia2026";
const MAX_CUPOS = 250;
const SHEETS_URL = "https://script.google.com/macros/s/AKfycbz-8KX14Ti3zxNeFRkFwakP9wWPwJDi_3tBM9X2ACiarneeJCqo3VBl1RRGOEGQxSM/exec";

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// Evita colisiones por doble clic simultáneo mientras Render está activo
const procesosActivos = new Set();

function normalizarCorreo(correo) {
  return String(correo || "").trim().toLowerCase();
}

function normalizarCedula(cedula) {
  return String(cedula || "").replace(/[^0-9a-zA-Z]/g, "").toUpperCase();
}

async function leerDB() {
  const res = await fetch(SHEETS_URL, { redirect: "follow" });
  if (!res.ok) {
    throw new Error("No se pudo conectar con Google Sheets");
  }
  const data = await res.json();
  return {
    usuarios: Array.isArray(data.usuarios) ? data.usuarios : [],
    registros: Array.isArray(data.registros) ? data.registros : []
  };
}

async function guardarEnSheets(tipo, datos) {
  const res = await fetch(SHEETS_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tipo, datos }),
    redirect: "follow"
  });
  if (!res.ok) {
    throw new Error("No se pudo conectar con Google Sheets");
  }

  const texto = await res.text();
  let respuesta = {};
  try {
    respuesta = JSON.parse(texto);
  } catch (e) {
    throw new Error("Google Sheets devolvió una respuesta inválida. Intenta de nuevo.");
  }

  if (respuesta && respuesta.ok === false) {
    throw new Error(respuesta.error || "Google Sheets no pudo guardar los datos.");
  }

  return respuesta;
}

function encriptarClave(password) {
  return crypto.createHash("sha256").update(String(password)).digest("hex");
}

// 0. Consultar cupos disponibles
app.get("/api/cupos", async (req, res) => {
  try {
    const db = await leerDB();
    const ocupados = db.registros.length;
    const disponibles = Math.max(0, MAX_CUPOS - ocupados);
    res.json({
      ok: true,
      maxCupos: MAX_CUPOS,
      ocupados,
      disponibles,
      lleno: disponibles === 0
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Error consultando cupos disponibles." });
  }
});

// 1. Crear cuenta
app.post("/api/crear-cuenta", async (req, res) => {
  const { correo, password } = req.body;
  if (!correo || !password || String(password).length < 4) {
    return res.status(400).json({ ok: false, error: "Ingresa un correo válido y una contraseña de al menos 4 caracteres." });
  }

  const correoLimpio = normalizarCorreo(correo);
  const claveHash = encriptarClave(password);
  const lockKey = `cuenta:${correoLimpio}`;

  if (procesosActivos.has(lockKey)) {
    return res.status(429).json({ ok: false, error: "Tu cuenta se está creando, espera un segundo..." });
  }

  procesosActivos.add(lockKey);
  try {
    const db = await leerDB();
    if (db.registros.length >= MAX_CUPOS) {
      return res.status(400).json({
        ok: false,
        error: "Las inscripciones están llenas. Para más información, contáctate al WhatsApp que está abajo."
      });
    }

    const existente = db.usuarios.find((u) => normalizarCorreo(u.correo) === correoLimpio);
    if (existente) {
      // Si dio doble clic con la misma clave, lo dejamos pasar con su token real sin dar error
      if (String(existente.password || "").trim() === claveHash && existente.token) {
        const yaRegistro = db.registros.some((r) => normalizarCorreo(r.correoCuenta) === correoLimpio);
        return res.json({ ok: true, token: String(existente.token).trim(), correo: correoLimpio, yaRegistro });
      }
      return res.status(400).json({ ok: false, error: "Este correo ya tiene una cuenta. Inicia sesión." });
    }

    const token = crypto.randomBytes(24).toString("hex");
    const nuevoUsuario = {
      correo: correoLimpio,
      password: claveHash,
      token
    };

    await guardarEnSheets("usuario", nuevoUsuario);

    res.json({ ok: true, token, correo: correoLimpio, yaRegistro: false });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || "No se pudo crear la cuenta. Intenta de nuevo." });
  } finally {
    procesosActivos.delete(lockKey);
  }
});

// 2. Iniciar sesión
app.post("/api/iniciar-sesion", async (req, res) => {
  try {
    const { correo, password } = req.body;
    const db = await leerDB();
    const correoLimpio = normalizarCorreo(correo);
    const claveHash = encriptarClave(password || "");

    const usuario = db.usuarios.find(
      (u) => normalizarCorreo(u.correo) === correoLimpio && String(u.password || "").trim() === claveHash
    );

    if (!usuario) {
      return res.status(401).json({ ok: false, error: "Correo o contraseña incorrectos." });
    }

    const yaRegistro = db.registros.some((r) => normalizarCorreo(r.correoCuenta) === correoLimpio);
    res.json({ ok: true, token: String(usuario.token || "").trim(), correo: correoLimpio, yaRegistro });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Error al iniciar sesión. Intenta de nuevo." });
  }
});

// 3. Apartar cupo
app.post("/api/apartar-cupo", async (req, res) => {
  const { token, correo, nombreApellido, telefono, cedula, dondeVive, perteneceIglesia, nombreIglesia } = req.body;
  const tokenLimpio = String(token || "").trim();
  const correoEnviado = normalizarCorreo(correo);
  const lockKey = `cupo:${tokenLimpio || correoEnviado}`;

  if (procesosActivos.has(lockKey)) {
    return res.status(429).json({ ok: false, error: "Procesando tu cupo, espera un momento..." });
  }

  procesosActivos.add(lockKey);
  try {
    const db = await leerDB();

    // Busca primero por token limpio; si el navegador envió correo y el token cambió, respalda con el correo
    let usuario = tokenLimpio
      ? db.usuarios.find((u) => String(u.token || "").trim() === tokenLimpio)
      : null;

    if (!usuario && correoEnviado) {
      usuario = db.usuarios.find((u) => normalizarCorreo(u.correo) === correoEnviado);
    }

    if (!usuario) {
      return res.status(401).json({ ok: false, error: "Sesión inválida. Vuelve a iniciar sesión." });
    }

    const correoUsuario = normalizarCorreo(usuario.correo);

    if (db.registros.some((r) => normalizarCorreo(r.correoCuenta) === correoUsuario)) {
      return res.status(400).json({ ok: false, error: "Ya apartaste tu cupo con esta cuenta." });
    }

    if (db.registros.length >= MAX_CUPOS) {
      return res.status(400).json({
        ok: false,
        error: "Las inscripciones están llenas. Para más información, contáctate al WhatsApp que está abajo."
      });
    }

    const cedulaLimpia = String(cedula || "").trim().toUpperCase();
    const cedulaSoloCaracteres = normalizarCedula(cedulaLimpia);
    if (db.registros.some((r) => normalizarCedula(r.cedula) === cedulaSoloCaracteres)) {
      return res.status(400).json({ ok: false, error: "Esta cédula ya se encuentra registrada." });
    }

    const esMiembro = perteneceIglesia === "Sí";
    if (!nombreApellido || !telefono || !cedulaLimpia || !dondeVive || (esMiembro && !nombreIglesia)) {
      return res.status(400).json({ ok: false, error: "Por favor completa todos los campos obligatorios." });
    }

    const nuevoRegistro = {
      controlInterno: db.registros.length + 1,
      fechaRegistro: new Date().toLocaleString("es-VE", { timeZone: "America/Caracas" }),
      correoCuenta: correoUsuario,
      nombreApellido: String(nombreApellido).trim(),
      cedula: cedulaLimpia,
      telefono: String(telefono).trim(),
      dondeVive: String(dondeVive).trim(),
      perteneceIglesia: esMiembro ? "Sí" : "No",
      nombreIglesia: esMiembro ? String(nombreIglesia).trim() : "No aplica"
    };

    await guardarEnSheets("registro", nuevoRegistro);

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || "No se pudo guardar tu cupo. Intenta de nuevo." });
  } finally {
    procesosActivos.delete(lockKey);
  }
});

// 4. Recuperar contraseña (validando correo + cédula registrada)
app.post("/api/recuperar-password", async (req, res) => {
  try {
    const { correo, cedula, nuevaPassword } = req.body;
    const correoLimpio = normalizarCorreo(correo);
    const cedulaNorm = normalizarCedula(cedula);

    if (!correoLimpio || !cedulaNorm || !nuevaPassword || String(nuevaPassword).length < 4) {
      return res.status(400).json({ ok: false, error: "Completa correo, cédula y una nueva contraseña de al menos 4 caracteres." });
    }

    const db = await leerDB();
    const usuario = db.usuarios.find((u) => normalizarCorreo(u.correo) === correoLimpio);
    if (!usuario) {
      return res.status(404).json({ ok: false, error: "No existe una cuenta con ese correo." });
    }

    const registro = db.registros.find(
      (r) => normalizarCorreo(r.correoCuenta) === correoLimpio && normalizarCedula(r.cedula) === cedulaNorm
    );
    if (!registro) {
      return res.status(400).json({ ok: false, error: "La cédula no coincide con un cupo registrado bajo ese correo." });
    }

    const nuevoToken = crypto.randomBytes(24).toString("hex");
    await guardarEnSheets("recuperar_password", {
      correo: correoLimpio,
      password: encriptarClave(nuevaPassword),
      token: nuevoToken
    });

    res.json({ ok: true, token: nuevoToken, correo: correoLimpio });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || "No se pudo actualizar la contraseña." });
  }
});

// 5. Descargar Excel de control interno
app.get("/descargar-excel", async (req, res) => {
  if (req.query.clave !== CLAVE_ADMIN) {
    return res.status(403).send("Acceso denegado. Clave incorrecta.");
  }

  try {
    const db = await leerDB();
    const filas = db.registros.map((r) => ({
      "N° Control": r.controlInterno,
      "Fecha de Registro": r.fechaRegistro,
      "Nombre y Apellido": r.nombreApellido,
      "Cédula": r.cedula,
      "Teléfono": r.telefono,
      "Dónde Vive": r.dondeVive,
      "¿Pertenece a una Iglesia?": r.perteneceIglesia,
      "Nombre de la Iglesia": r.nombreIglesia,
      "Correo de Cuenta": r.correoCuenta
    }));

    const libro = XLSX.utils.book_new();
    const hoja = XLSX.utils.json_to_sheet(filas);
    XLSX.utils.book_append_sheet(libro, hoja, "Registros");

    const buffer = XLSX.write(libro, { type: "buffer", bookType: "xlsx" });

    res.setHeader("Content-Disposition", 'attachment; filename="Registro_Actividad_1_Diciembre.xlsx"');
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.send(buffer);
  } catch (err) {
    res.status(500).send("Error generando el archivo Excel.");
  }
});

app.listen(PORT, () => {
  console.log(`Servidor corriendo en http://localhost:${PORT}`);
});
