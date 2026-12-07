// =====================================================================
//  Met à jour les fichiers historique/<id>.json avec les prix actuels
//  des stations listées dans stations.js.
//
//  Lancé automatiquement par .github/workflows/historique-prix.yml
//  (ou à la main : node scripts/maj-historique.js).
//
//  Principe : on n'enregistre que les CHANGEMENTS.
//   - prix différent du dernier prix enregistré  -> nouveau point,
//     daté de la mise à jour déclarée par la station (xxx_maj) ;
//   - carburant devenu indisponible / en rupture -> point "null"
//     (la courbe s'interrompt) ;
//   - rien de nouveau -> rien n'est écrit.
//
//  Format d'un point : [horodatage en secondes (UTC), prix ou null]
// =====================================================================
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const HISTORY_DIR = path.join(ROOT, "historique");
const API_BASE =
  process.env.API_BASE ||
  "https://data.economie.gouv.fr/api/explore/v2.1/catalog/datasets/prix-des-carburants-en-france-flux-instantane-v2/records";
const BATCH_SIZE = 50;

// clé dans l'API -> nom utilisé dans carburants_indisponibles / carburants_rupture_temporaire
const FUELS = { gazole: "Gazole", e85: "E85", gplc: "GPLc", e10: "E10", sp98: "SP98", sp95: "SP95" };

const SELECT = [
  "id",
  ...Object.keys(FUELS).flatMap((k) => [`${k}_prix`, `${k}_maj`]),
  "carburants_indisponibles",
  "carburants_rupture_temporaire"
].join(",");

/* ---------------------------- Lecture des stations ---------------------------- */

function readStationIds() {
  const code = fs.readFileSync(path.join(ROOT, "stations.js"), "utf8");
  const stations = new vm.Script(code + "\n;stationsParVille;").runInNewContext({});
  const ids = new Set();
  Object.values(stations).forEach((list) => list.forEach((s) => ids.add(String(s.id))));
  return [...ids];
}

/* ---------------------------------- API ---------------------------------- */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(url) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastError = err;
      await sleep(attempt * 2000);
    }
  }
  throw lastError;
}

async function fetchBatch(ids) {
  const quote = (id) => `"${id}"`;
  const numeric = ids.every((id) => /^\d+$/.test(id));
  const lists = numeric ? [ids.join(", "), ids.map(quote).join(", ")] : [ids.map(quote).join(", ")];

  let lastError;
  for (const list of lists) {
    const params = new URLSearchParams({
      select: SELECT,
      where: `id in (${list})`,
      limit: String(ids.length),
      timezone: "Europe/Paris"
    });
    try {
      const data = await fetchJson(`${API_BASE}?${params.toString()}`);
      return data.results || [];
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

/* ------------------------------- Historique ------------------------------- */

function toList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return value.split(/[,;]\s*/).filter(Boolean);
  return [];
}

function toSeconds(iso) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : NaN;
}

// Date d'un nouveau point : la mise à jour déclarée par la station, sans dépasser "maintenant".
// Si cette date n'est pas postérieure au point précédent (ex. un carburant revient après une
// rupture sans que la station ait changé sa date de mise à jour), on prend l'heure de détection.
function pointTime(majSec, lastTs, nowSec) {
  let t = Number.isFinite(majSec) ? Math.min(majSec, nowSec) : nowSec;
  if (lastTs !== undefined && t <= lastTs) t = Math.max(nowSec, lastTs + 1);
  return t;
}

function readHistory(id) {
  const file = path.join(HISTORY_DIR, `${id}.json`);
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data && data.carburants) return data;
  } catch (e) {
    // fichier absent ou illisible : on repart de zéro
  }
  return null;
}

// Un carburant par ligne : les différences dans GitHub restent lisibles
function serialize(history) {
  const lines = Object.entries(history.carburants).map(([key, points]) => `${JSON.stringify(key)}:${JSON.stringify(points)}`);
  return `{"id":${JSON.stringify(history.id)},"depuis":${history.depuis},"carburants":{\n${lines.join(",\n")}\n}}\n`;
}

// Retourne true si l'historique a changé
function updateHistory(history, record, nowSec) {
  let changed = false;
  const ruptures = toList(record.carburants_rupture_temporaire);
  const indisponibles = toList(record.carburants_indisponibles);

  for (const [key, alias] of Object.entries(FUELS)) {
    const price = record[`${key}_prix`];
    const majSec = toSeconds(record[`${key}_maj`]);
    const unavailable = ruptures.includes(alias) || indisponibles.includes(alias);
    const value = !unavailable && typeof price === "number" && price > 0 ? Math.round(price * 1000) / 1000 : null;

    const series = history.carburants[key];

    if (!series) {
      // carburant jamais vu : on ne crée la série qu'à partir d'un vrai prix
      if (value === null) continue;
      history.carburants[key] = [[pointTime(majSec, undefined, nowSec), value]];
      changed = true;
      continue;
    }

    const last = series[series.length - 1];
    if (value !== null) {
      if (last[1] !== value) {
        series.push([pointTime(majSec, last[0], nowSec), value]);
        changed = true;
      }
    } else if (last[1] !== null) {
      series.push([pointTime(NaN, last[0], nowSec), null]);
      changed = true;
    }
  }
  return changed;
}

/* ---------------------- Journal des vérifications ---------------------- */

const CHECKS_FILE = path.join(HISTORY_DIR, "_verifications.json");
const CHECKS_KEPT = 96; // les 96 derniers passages (2 jours à raison d'un passage toutes les 30 minutes)

// Écrit l'heure de CHAQUE passage, même sans changement de prix.
function writeChecks(nowSec, summary) {
  let previous = [];
  try {
    const data = JSON.parse(fs.readFileSync(CHECKS_FILE, "utf8"));
    if (Array.isArray(data.dernieres_verifications)) previous = data.dernieres_verifications;
  } catch (e) {
    // premier passage : pas de fichier
  }
  const recent = [...previous, nowSec].slice(-CHECKS_KEPT);

  const parisTime = new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Europe/Paris",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).format(new Date(nowSec * 1000));

  const lines = [
    `"derniere_verification": ${JSON.stringify(`${parisTime} (heure de Paris)`)}`,
    `"derniere_verification_utc": ${JSON.stringify(new Date(nowSec * 1000).toISOString())}`,
    `"stations_suivies": ${summary.followed}`,
    `"stations_modifiees": ${summary.updated}`,
    `"stations_absentes": ${JSON.stringify(summary.missing)}`,
    `"dernieres_verifications": ${JSON.stringify(recent)}`
  ];
  fs.writeFileSync(CHECKS_FILE, `{\n${lines.join(",\n")}\n}\n`);
}

/* ---------------------------------- Main ---------------------------------- */

async function main() {
  const ids = readStationIds();
  console.log(`${ids.length} station(s) dans stations.js`);

  const records = new Map();
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const batch = ids.slice(i, i + BATCH_SIZE);
    (await fetchBatch(batch)).forEach((r) => records.set(String(r.id), r));
  }

  fs.mkdirSync(HISTORY_DIR, { recursive: true });
  const nowSec = Math.floor(Date.now() / 1000);
  let updated = 0;
  const missing = [];

  for (const id of ids) {
    const record = records.get(id);
    if (!record) {
      console.warn(`⚠️  Station ${id} absente de l'API (fermée ou identifiant incorrect ?)`);
      missing.push(id);
      continue;
    }

    const existing = readHistory(id);
    const history = existing || { id, depuis: nowSec, carburants: {} };

    if (updateHistory(history, record, nowSec)) {
      fs.writeFileSync(path.join(HISTORY_DIR, `${id}.json`), serialize(history));
      updated++;
      console.log(`✅ ${id} mis à jour`);
    }
  }

  writeChecks(nowSec, { followed: ids.length, updated, missing });

  console.log(`Terminé : ${updated} station(s) modifiée(s), ${missing.length} absente(s) de l'API.`);
}

main().catch((err) => {
  console.error("Échec de la mise à jour :", err);
  process.exit(1);
});
