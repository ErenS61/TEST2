// =====================================================================
//  Met à jour les fichiers historique/<id> - <nom de la station>.json
//  avec les prix actuels des stations listées dans stations.js.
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
//  Anti « faux changements » : l'API de l'État renvoie parfois, pendant un seul
//  passage, un ancien prix ou un carburant absent, puis redonne les bonnes valeurs.
//  Un changement n'est donc enregistré que s'il est CONFIRMÉ :
//   - soit parce que la station l'a déclaré après notre dernier point (date xxx_maj plus récente),
//   - soit parce qu'on le revoit au passage suivant.
//  En attendant, il est noté dans historique/_en_attente.json.
//
//  Format d'un point : ["JJ/MM/AAAA - hh:mm:ss" (heure de Paris), horodatage en secondes (UTC), prix ou null]
//  Les virgules sont écrites EN DÉBUT de ligne : quand un point est ajouté, GitHub n'affiche
//  qu'une seule ligne ajoutée (et plus la ligne précédente supprimée puis remise).
//  Les anciens fichiers (autre format, autre nom) sont convertis automatiquement.
// =====================================================================
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const HISTORY_DIR = path.join(ROOT, "historique");
const CHECKS_FILE = path.join(HISTORY_DIR, "_verifications.json");
const PENDING_FILE = path.join(HISTORY_DIR, "_en_attente.json");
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

// Retourne [{ id, nom }, ...] (sans doublon d'identifiant)
function readStations() {
  const code = fs.readFileSync(path.join(ROOT, "stations.js"), "utf8");
  const byCity = new vm.Script(code + "\n;stationsParVille;").runInNewContext({});
  const stations = new Map();
  Object.values(byCity).forEach((list) =>
    list.forEach((s) => {
      if (!stations.has(String(s.id))) stations.set(String(s.id), { id: String(s.id), nom: s.nom });
    })
  );
  return [...stations.values()];
}

// Nom du fichier d'une station : "68200026 - Costco Mulhouse.json".
// ⚠️ La même fonction existe dans script.js : les deux doivent rester identiques.
function historyFileName(id, nom) {
  const clean = String(nom || "")
    .normalize("NFC")
    .replace(/[\\/:*?"<>|]/g, "-") // caractères interdits dans un nom de fichier
    .replace(/\s+/g, " ")
    .trim();
  return clean ? `${id} - ${clean}.json` : `${id}.json`;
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

/* ------------------------------- Dates ------------------------------- */

function toList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return value.split(/[,;]\s*/).filter(Boolean);
  return [];
}

const PARIS_DATE = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23"
});

// 1796376600 -> "21/12/2026 - 11:20:34" (heure de Paris)
function formatParis(sec) {
  const parts = Object.fromEntries(PARIS_DATE.formatToParts(new Date(sec * 1000)).map((x) => [x.type, x.value]));
  return `${parts.day}/${parts.month}/${parts.year} - ${parts.hour}:${parts.minute}:${parts.second}`;
}

// 1796376600 -> "21/12/2026" (heure de Paris)
function formatParisDay(sec) {
  return formatParis(sec).split(" - ")[0];
}

function toSeconds(iso) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : NaN;
}

// Date d'un nouveau point : la date donnée (mise à jour déclarée par la station, ou première
// observation), sans dépasser "maintenant". Si elle n'est pas postérieure au point précédent,
// on prend l'heure de détection.
function pointTime(wantedSec, lastTs, nowSec) {
  let t = Number.isFinite(wantedSec) ? Math.min(wantedSec, nowSec) : nowSec;
  if (lastTs !== undefined && t <= lastTs) t = Math.max(nowSec, lastTs + 1);
  return t;
}

/* ---------------------------- Fichiers d'historique ---------------------------- */

// Associe chaque identifiant aux fichiers qui existent déjà : "68200026.json" ou "68200026 - xxx.json"
function listHistoryFiles() {
  const byId = new Map();
  if (!fs.existsSync(HISTORY_DIR)) return byId;
  for (const file of fs.readdirSync(HISTORY_DIR)) {
    const m = /^(\d+)(?: - .*)?\.json$/.exec(file);
    if (!m) continue;
    if (!byId.has(m[1])) byId.set(m[1], []);
    byId.get(m[1]).push(file);
  }
  return byId;
}

// Lit un fichier d'historique. En mémoire, un point reste [horodatage, prix] ; le format du
// fichier (avec la date lisible en premier) est géré ici et dans serialize().
function readHistoryFile(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data && data.carburants) {
      const carburants = {};
      for (const [key, points] of Object.entries(data.carburants)) {
        carburants[key] = points.map((pt) => (pt.length >= 3 ? [pt[1], pt[2]] : [pt[0], pt[1]]));
      }
      return { ...data, carburants };
    }
  } catch (e) {
    // fichier absent ou illisible : on repart de zéro
  }
  return null;
}

// Un point par ligne, virgule EN DÉBUT de ligne (sauf pour le premier point) :
//    ["21/12/2026 - 11:20:34", 1796376600, 2.305]
//   ,["22/12/2026 - 06:10:00", 1796450000, 2.299]
function serialize(history) {
  const fuels = Object.entries(history.carburants).map(([key, points]) => {
    const rows = points.map(
      ([t, p], i) => `      ${i === 0 ? " " : ","}[${JSON.stringify(formatParis(t))}, ${t}, ${p === null ? "null" : p}]`
    );
    return `    ${JSON.stringify(key)}: [\n${rows.join("\n")}\n    ]`;
  });
  const body = fuels.length ? `{\n${fuels.join(",\n")}\n  }` : "{}";
  return [
    "{",
    `  "id": ${JSON.stringify(history.id)},`,
    `  "nom": ${JSON.stringify(history.nom || "")},`,
    `  "depuis": ${history.depuis},`,
    `  "carburants": ${body}`,
    "}",
    ""
  ].join("\n");
}

/* --------------------------- Changements en attente --------------------------- */

// En mémoire : { "<id>": { "<carburant>": { valeur, depuis } } }
// Le fichier contient en plus le nom de la station et la date lisible (voir writePending).
function readPending() {
  try {
    const data = JSON.parse(fs.readFileSync(PENDING_FILE, "utf8"));
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const pending = {};
      for (const [id, entry] of Object.entries(data)) {
        // nouveau format : { nom, carburants: {...} } ; ancien format : directement les carburants
        const fuels = entry && entry.carburants && typeof entry.carburants === "object" ? entry.carburants : entry;
        const clean = {};
        for (const [key, p] of Object.entries(fuels || {})) {
          if (p && typeof p === "object" && "valeur" in p && Number.isFinite(p.depuis)) {
            clean[key] = { valeur: p.valeur, depuis: p.depuis };
          }
        }
        if (Object.keys(clean).length) pending[id] = clean;
      }
      return pending;
    }
  } catch (e) {
    // pas de fichier : rien en attente
  }
  return {};
}

// Écrit _en_attente.json, lisible : nom de la station + date (JJ/MM/AAAA) de la première observation.
//   "68200004": {
//     "nom": "Carrefour Mulhouse Dornach",
//     "carburants": { "gazole": { "valeur": 2.049, "date": "25/12/2026", "depuis": 1798157264 } }
//   }
function writePending(pending, names) {
  const out = {};
  for (const [id, fuels] of Object.entries(pending)) {
    if (!names.has(id)) continue; // station retirée de stations.js : on oublie ses notes
    out[id] = { nom: names.get(id), carburants: {} };
    for (const [key, p] of Object.entries(fuels)) {
      out[id].carburants[key] = { valeur: p.valeur, date: formatParisDay(p.depuis), depuis: p.depuis };
    }
  }
  writeIfDifferent(PENDING_FILE, `${JSON.stringify(out, null, 2)}\n`);
}

/* ------------------------------ Mise à jour ------------------------------ */

// Retourne true si un changement a été ENREGISTRÉ dans l'historique.
// pending : changements vus une seule fois, en attente de confirmation { carburant: { valeur, depuis } }
function updateHistory(history, record, nowSec, pending) {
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
      delete pending[key];
      changed = true;
      continue;
    }

    const last = series[series.length - 1];

    // Rien de nouveau (ou retour à la valeur enregistrée : le changement vu avant était une erreur de l'API)
    if (value === last[1]) {
      delete pending[key];
      continue;
    }

    // Nouveau prix déclaré par la station APRÈS notre dernier point : c'est un vrai changement
    const declaredAfterLastPoint = value !== null && Number.isFinite(majSec) && majSec > last[0];
    const waiting = pending[key];

    if (declaredAfterLastPoint) {
      series.push([pointTime(majSec, last[0], nowSec), value]);
      delete pending[key];
      changed = true;
    } else if (waiting && waiting.valeur === value) {
      // vu deux passages de suite : confirmé, daté de la première observation
      series.push([pointTime(waiting.depuis, last[0], nowSec), value]);
      delete pending[key];
      changed = true;
    } else {
      // vu une seule fois pour l'instant : on attend le passage suivant
      pending[key] = { valeur: value, depuis: nowSec };
    }
  }
  return changed;
}

/* ---------------------- Journal des vérifications ---------------------- */

// Écrit l'heure de CHAQUE passage, même sans changement de prix.
// Le fichier est entièrement réécrit à chaque passage (rien ne s'accumule).
function writeChecks(nowSec, summary) {
  const utc = new Date(nowSec * 1000).toISOString();

  // Un élément par ligne, numéroté (reste du JSON valide)
  const numbered = (items, label, format) =>
    items.length
      ? `{\n${items.map((item, i) => `    ${JSON.stringify(`${label} ${i + 1}`)}: ${JSON.stringify(format(item))}`).join(",\n")}\n  }`
      : "{}";

  const lines = [
    `  "derniere_verification": ${JSON.stringify(`${formatParis(nowSec)} (heure de Paris)`)}`,
    `  "derniere_verification_utc": ${JSON.stringify(utc)}`,
    `  "derniere_verification_horodatage": ${nowSec}`,
    `  "stations_suivies": ${summary.followed}`,
    `  "stations_modifiees": ${summary.updated.length}`,
    `  "stations_modifiees_liste": ${numbered(summary.updated, "Station", (st) => ({ id: st.id, nom: st.nom }))}`,
    `  "changements_en_attente": ${numbered(summary.pending, "Changement", (c) => c)}`,
    `  "stations_absentes": ${JSON.stringify(summary.missing)}`
  ];
  fs.writeFileSync(CHECKS_FILE, `{\n${lines.join(",\n")}\n}\n`);
}

/* ---------------------------------- Main ---------------------------------- */

function writeIfDifferent(file, text) {
  let current = null;
  try {
    current = fs.readFileSync(file, "utf8");
  } catch (e) {
    // le fichier n'existe pas encore
  }
  if (current === text) return false;
  fs.writeFileSync(file, text);
  return true;
}

async function main() {
  const stations = readStations();
  const ids = stations.map((st) => st.id);
  console.log(`${ids.length} station(s) dans stations.js`);

  const records = new Map();
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const batch = ids.slice(i, i + BATCH_SIZE);
    (await fetchBatch(batch)).forEach((r) => records.set(String(r.id), r));
  }

  fs.mkdirSync(HISTORY_DIR, { recursive: true });
  const nowSec = Math.floor(Date.now() / 1000);
  const existingFiles = listHistoryFiles();
  const pendingAll = readPending();

  const updated = []; // stations dont un prix a changé (changement enregistré) : { id, nom }
  const missing = [];
  let converted = 0; // fichiers réécrits sans changement de prix (nouveau format, nouveau nom...)
  let renamed = 0;

  for (const { id, nom } of stations) {
    const wanted = historyFileName(id, nom);
    const wantedPath = path.join(HISTORY_DIR, wanted);

    // Fichier existant sous un autre nom (ancien nom "<id>.json", station renommée...) : on le renomme
    const found = existingFiles.get(id) || [];
    if (!found.includes(wanted) && found.length) {
      fs.renameSync(path.join(HISTORY_DIR, found[0]), wantedPath);
      renamed++;
      console.log(`📝 ${found[0]} renommé en ${wanted}`);
    }

    const record = records.get(id);
    let history = readHistoryFile(wantedPath);

    let changed = false;
    if (record) {
      history = history || { id, depuis: nowSec, carburants: {} };
      const stationPending = pendingAll[id] || (pendingAll[id] = {});
      changed = updateHistory(history, record, nowSec, stationPending);
      if (!Object.keys(stationPending).length) delete pendingAll[id];
    } else {
      console.warn(`⚠️  Station ${id} absente de l'API (fermée ou identifiant incorrect ?)`);
      missing.push(id);
    }

    if (history) {
      history.id = id;
      history.nom = nom;
      const written = writeIfDifferent(wantedPath, serialize(history));
      if (changed) {
        updated.push({ id, nom });
        console.log(`✅ ${id} (${nom}) mis à jour`);
      } else if (written) {
        converted++;
      }
    }
  }

  // Changements vus une seule fois, en attente de confirmation (pour le journal)
  const names = new Map(stations.map((st) => [st.id, st.nom]));
  const pendingList = [];
  for (const [id, fuels] of Object.entries(pendingAll)) {
    if (!names.has(id)) continue;
    for (const [key, p] of Object.entries(fuels)) {
      pendingList.push({
        id,
        nom: names.get(id) || "",
        carburant: FUELS[key] || key,
        valeur: p.valeur === null ? "indisponible" : p.valeur
      });
    }
  }

  writePending(pendingAll, names);
  writeChecks(nowSec, { followed: ids.length, updated, missing, pending: pendingList });

  console.log(
    `Terminé : ${updated.length} station(s) modifiée(s), ${pendingList.length} changement(s) en attente, ` +
      `${converted} fichier(s) converti(s), ${renamed} renommé(s), ${missing.length} absente(s) de l'API.`
  );
}

main().catch((err) => {
  console.error("Échec de la mise à jour :", err);
  process.exit(1);
});
