// =====================================================================
//  Prix Carburants — script principal
//  (stations.js et services.js sont chargés avant ce fichier par index.html)
//
//  Tout le code est dans une IIFE : aucune variable ne peut entrer en
//  conflit avec celles de stations.js / services.js. Seules les fonctions
//  appelées par les boutons de index.html (onclick="...") sont exposées
//  à la fin du fichier.
// =====================================================================
(function () {
  "use strict";

  /* ===================================================================
   *  CONSTANTES
   * =================================================================== */

  const API_BASE =
    "https://data.economie.gouv.fr/api/explore/v2.1/catalog/datasets/prix-des-carburants-en-france-flux-instantane-v2/records";

  const STATION_FIELDS = [
    "id",
    "adresse",
    "cp",
    "ville",
    "departement",
    "region",
    "gazole_prix",
    "gazole_maj",
    "e85_prix",
    "e85_maj",
    "gplc_prix",
    "gplc_maj",
    "e10_prix",
    "e10_maj",
    "sp98_prix",
    "sp98_maj",
    "sp95_prix",
    "sp95_maj",
    "carburants_indisponibles",
    "carburants_rupture_temporaire",
    "geom",
    "services_service",
    "horaires"
  ];

  const CARBURANTS = {
    gazole_prix: { nom: "Gazole (B7)", icone: "fa-solid fa-oil-can", couleur: "#cccc00", alias: "Gazole" },
    e85_prix: { nom: "E85", icone: "fa-solid fa-leaf", couleur: "#33cc33", alias: "E85" },
    gplc_prix: { nom: "GPLc (LPG)", icone: "fa-solid fa-fire", couleur: "#ff6600", alias: "GPLc" },
    e10_prix: { nom: "SP95-E10", icone: "fa-solid fa-gas-pump", couleur: "#3399ff", alias: "E10" },
    sp98_prix: { nom: "SP98 (E5)", icone: "fa-solid fa-car-side", couleur: "#ff3366", alias: "SP98" },
    sp95_prix: { nom: "SP95 (E5)", icone: "fa-solid fa-truck-pickup", couleur: "#66ccff", alias: "SP95" }
  };

  const BUTTON_DELAY = 100; // délai entre chaque bouton flottant (ms)
  const REFRESH_AFTER_MS = 15 * 60 * 1000; // rafraîchit les prix au retour dans l'appli après 15 min
  const MAP_CACHE_TTL_MS = 10 * 60 * 1000; // la carte réutilise ses données pendant 10 min
  const MAP_BATCH_SIZE = 50; // nb de stations par requête pour la carte (l'API limite à 100)

  /* ===================================================================
   *  ÉTAT
   * =================================================================== */

  let selectedCity = localStorage.getItem("selectedCity") || "";
  let selectedStationId = localStorage.getItem("stationId") || "";
  let currentStationData = null;
  let lastLoadTime = 0;
  let loadController = null; // AbortController de la requête de prix en cours
  let activeMap = null; // instance Leaflet ouverte
  let mapCache = { time: 0, records: new Map() };
  let swRegistration = null;
  let buttonsExpanded = false;

  /* ===================================================================
   *  OUTILS
   * =================================================================== */

  function $(id) {
    return document.getElementById(id);
  }

  // Crée un élément ; le texte est toujours inséré via textContent (pas d'injection HTML possible)
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function icon(classes) {
    return el("i", classes);
  }

  function readJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch (e) {
      return fallback;
    }
  }

  function getFavorites() {
    const favorites = readJSON("fuelFavorites", []);
    return Array.isArray(favorites) ? favorites : [];
  }

  function saveFavorites(favorites) {
    localStorage.setItem("fuelFavorites", JSON.stringify(favorites));
  }

  // Migration des anciens favoris (objet) vers le nouveau format (tableau)
  (function migrateFavorites() {
    const old = readJSON("fuelFavorites", null);
    if (old && !Array.isArray(old)) {
      saveFavorites(Object.values(old));
    }
  })();

  // Retrouve { ville, station } à partir de l'identifiant d'une station
  function findStation(stationId) {
    for (const [ville, stations] of Object.entries(stationsParVille)) {
      const station = stations.find((s) => String(s.id) === String(stationId));
      if (station) return { ville, station };
    }
    return null;
  }

  function allStationEntries() {
    const entries = [];
    for (const [ville, stations] of Object.entries(stationsParVille)) {
      stations.forEach((station) => entries.push({ ville, station }));
    }
    return entries;
  }

  // Message "Chargement…" dont les trois points sautent de haut en bas, l'un après l'autre
  function buildLoading(text, className) {
    if (!$("loading-styles")) {
      const style = document.createElement("style");
      style.id = "loading-styles";
      style.textContent = `
        .loading-dots span { display: inline-block; animation: loadingDotJump 1.2s infinite ease-in-out; }
        .loading-dots span:nth-child(2) { animation-delay: 0.15s; }
        .loading-dots span:nth-child(3) { animation-delay: 0.3s; }
        @keyframes loadingDotJump {
          0%, 60%, 100% { transform: translateY(0); }
          30% { transform: translateY(-0.5em); }
        }
        @media (prefers-reduced-motion: reduce) { .loading-dots span { animation: none; } }
      `;
      document.head.appendChild(style);
    }
    const box = el("div", className, text);
    const dots = el("span", "loading-dots");
    for (let i = 0; i < 3; i++) dots.appendChild(el("span", null, "."));
    box.appendChild(dots);
    return box;
  }

  function showSystemMessage(message, isError = false) {
    const msg = document.createElement("div");
    msg.className = "system-message";
    msg.textContent = message;
    if (isError) msg.classList.add("error-message");
    document.body.appendChild(msg);
    setTimeout(() => {
      msg.style.opacity = "0";
      setTimeout(() => msg.remove(), 500);
    }, 3000);
  }

  // Fenêtre modale générique (même structure HTML que les anciennes modales)
  // prefix : "favorites" | "services" | "hours" | "map" | "navigation" | "history"
  function createModal(prefix, titleText, onClose) {
    const modal = el("div", `${prefix}-modal`);
    const content = el("div", `${prefix}-content`);
    const closeButton = el("button", `close-${prefix}`, "\u00d7");
    closeButton.addEventListener("click", () => {
      modal.remove();
      if (onClose) onClose();
    });
    content.appendChild(closeButton);
    if (titleText) content.appendChild(el("h2", null, titleText));
    modal.appendChild(content);
    document.body.appendChild(modal);
    modal.style.display = "flex";
    return { modal, content };
  }

  function destroyMap() {
    if (activeMap) {
      activeMap.remove();
      activeMap = null;
    }
  }

  function closeModals() {
    destroyMap();
    document.querySelectorAll(".map-modal, .favorites-modal").forEach((m) => m.remove());
  }

  /* ===================================================================
   *  MISE À JOUR DE LA PWA (remplace le vidage de cache au démarrage)
   * =================================================================== */

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;

    // Si une ancienne version contrôlait déjà la page, un changement de
    // contrôleur = une nouvelle version vient de prendre le relais.
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;

    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || reloading) return;
      reloading = true;
      showSystemMessage("Nouvelle version installée, rechargement…");
      setTimeout(() => location.reload(), 800);
    });

    navigator.serviceWorker
      .register("service_worker.js", { updateViaCache: "none" })
      .then((registration) => {
        swRegistration = registration;
        registration.update().catch(() => {});
      })
      .catch((err) => console.warn("Service worker non enregistré :", err));
  }

  function checkForAppUpdate() {
    if (swRegistration) swRegistration.update().catch(() => {});
  }

  /* ===================================================================
   *  BOUTONS FLOTTANTS
   * =================================================================== */

  function initFloatingButtons() {
    const mainButton = $("mainFloatingButton");
    if (!mainButton) {
      console.error("Bouton principal non trouvé");
      return;
    }
    mainButton.addEventListener("click", toggleButtons);
  }

  function toggleButtons() {
    const mainButton = $("mainFloatingButton");
    const allButtons = document.querySelectorAll(".floating-buttons button:not(.main-button)");
    if (!mainButton) return;

    if (!buttonsExpanded) {
      // Déployer les boutons : "+" devient "-"
      mainButton.innerHTML = '<i class="fa-solid fa-minus"></i>';
      Array.from(allButtons).forEach((button, index) => {
        setTimeout(() => button.classList.add("visible"), index * BUTTON_DELAY);
      });
    } else {
      // Replier les boutons : "-" devient "+"
      mainButton.innerHTML = '<i class="fa-solid fa-plus"></i>';
      Array.from(allButtons)
        .reverse()
        .forEach((button, index) => {
          setTimeout(() => button.classList.remove("visible"), index * BUTTON_DELAY);
        });
    }
    buttonsExpanded = !buttonsExpanded;
  }

  function hideStationButtons() {
    ["favoriteButton", "servicesButton", "hoursButton", "historyButton"].forEach((id) => {
      const button = $(id);
      if (button) button.style.display = "none";
    });
  }

  /* ===================================================================
   *  SÉLECTEURS VILLE / STATION
   * =================================================================== */

  function fillStationOptions(stationSelect, ville, selectedId) {
    stationSelect.innerHTML = '<option value="">Choisir une station...</option>';
    if (!ville || !stationsParVille[ville]) return;
    stationsParVille[ville].forEach((station) => {
      const option = document.createElement("option");
      option.value = station.id;
      option.textContent = station.nom;
      if (selectedId && String(station.id) === String(selectedId)) option.selected = true;
      stationSelect.appendChild(option);
    });
  }

  function createVilleEtStationSelectors() {
    const container = $("stationSelectorContainer");
    if (!container) {
      console.error("Conteneur des sélecteurs non trouvé");
      return;
    }

    // --- Sélecteur de ville ---
    const villeSelect = document.createElement("select");
    villeSelect.id = "villeSelector";
    villeSelect.innerHTML = '<option value="">Choisir une ville...</option>';
    if (!selectedCity) villeSelect.classList.add("default-selection");

    Object.keys(stationsParVille)
      .sort()
      .forEach((ville) => {
        const option = document.createElement("option");
        option.value = ville;
        option.textContent = ville;
        if (ville === selectedCity) option.selected = true;
        villeSelect.appendChild(option);
      });

    // --- Sélecteur de station ---
    const stationSelect = document.createElement("select");
    stationSelect.id = "stationSelector";
    stationSelect.style.display = selectedCity ? "inline-block" : "none";
    if (!selectedStationId) stationSelect.classList.add("default-selection");
    fillStationOptions(stationSelect, selectedCity, selectedStationId);

    // --- Changement de ville ---
    villeSelect.addEventListener("change", function () {
      const ville = this.value;
      this.classList.toggle("default-selection", !ville);

      selectedCity = ville;
      selectedStationId = "";
      localStorage.setItem("selectedCity", ville);
      localStorage.removeItem("stationId");
      abortCurrentLoad();

      stationSelect.classList.add("default-selection");
      fillStationOptions(stationSelect, ville, "");
      stationSelect.style.display = ville && stationsParVille[ville] ? "inline-block" : "none";

      resetDisplay();
    });

    // --- Changement de station (plus de location.reload) ---
    stationSelect.addEventListener("change", function () {
      const stationId = this.value;
      this.classList.toggle("default-selection", !stationId);
      selectedStationId = stationId;

      if (stationId) {
        localStorage.setItem("stationId", stationId);
        loadStationData();
      } else {
        localStorage.removeItem("stationId");
        abortCurrentLoad();
        resetDisplay();
      }
    });

    container.innerHTML = "";
    container.appendChild(villeSelect);
    container.appendChild(stationSelect);
  }

  // Sélectionne une ville + une station par code (favoris, carte)
  function selectStationProgrammatically(ville, stationId) {
    const villeSelect = $("villeSelector");
    const stationSelect = $("stationSelector");
    if (!villeSelect || !stationSelect) return;

    villeSelect.value = ville;
    villeSelect.dispatchEvent(new Event("change")); // remplit la liste des stations (synchrone)

    stationSelect.value = String(stationId);
    stationSelect.dispatchEvent(new Event("change")); // charge les prix

    closeModals();
  }

  function resetDisplay() {
    currentStationData = null;
    const container = $("carburantContainer");
    if (container) container.replaceChildren();
    const pageTitle = $("pageTitle");
    if (pageTitle) pageTitle.textContent = "⛽ Prix Carburants";
    const stationInfo = $("stationInfo");
    if (stationInfo) stationInfo.replaceChildren();
    hideStationButtons();
  }

  /* ===================================================================
   *  CHARGEMENT ET AFFICHAGE DES PRIX D'UNE STATION
   * =================================================================== */

  function abortCurrentLoad() {
    if (loadController) {
      loadController.abort();
      loadController = null;
    }
  }

  function buildMessageCard(title, subtitle) {
    const card = el("div", "rupture");
    card.appendChild(el("div", "message", title));
    if (subtitle) card.appendChild(el("div", "maj", subtitle));
    return card;
  }

  // silent = true : on garde l'affichage actuel pendant la mise à jour
  // (rafraîchissement automatique ou bouton "actualiser")
  // Retourne true si les prix ont bien été chargés.
  async function loadStationData({ silent = false } = {}) {
    if (!selectedStationId) return false;

    const stationId = selectedStationId;
    const found = findStation(stationId);
    const nomStation = found ? found.station.nom : "";

    const pageTitle = $("pageTitle");
    if (pageTitle) pageTitle.textContent = `⛽ Prix Carburants - ${nomStation}`;

    const container = $("carburantContainer");
    if (!silent && container) {
      container.replaceChildren(buildLoading("Chargement des prix", "maj"));
    }

    abortCurrentLoad();
    const controller = new AbortController();
    loadController = controller;

    const params = new URLSearchParams({
      select: STATION_FIELDS.join(", "),
      limit: "1",
      refine: `id:${stationId}`,
      lang: "fr",
      timezone: "Europe/Paris"
    });

    try {
      const res = await fetch(`${API_BASE}?${params.toString()}`, {
        cache: "no-store",
        signal: controller.signal
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();

      // L'utilisateur a changé de station pendant le chargement : on ignore ce résultat
      if (stationId !== selectedStationId) return false;

      const record = data.results && data.results[0];
      if (!record) {
        if (container) {
          container.replaceChildren(
            buildMessageCard("Station introuvable", "Cette station n'est plus dans les données de l'État.")
          );
        }
        return false;
      }

      currentStationData = { ...record, nom: nomStation };
      lastLoadTime = Date.now();
      renderStation(record);
      return true;
    } catch (err) {
      if (err.name === "AbortError") return false;
      console.error("Erreur lors du chargement des données :", err);
      if (stationId === selectedStationId) {
        if (silent) {
          showSystemMessage("Impossible d'actualiser les prix", true);
        } else if (container) {
          container.replaceChildren(
            buildMessageCard("Impossible de charger les prix", "Vérifie ta connexion puis appuie sur ↻ pour réessayer.")
          );
        }
      }
      return false;
    } finally {
      if (loadController === controller) loadController = null;
    }
  }

  function renderStation(record) {
    // Boutons : favori / services / horaires
    const favButton = $("favoriteButton");
    if (favButton) {
      favButton.style.display = "flex";
      const isFavorite = getFavorites().some((fav) => String(fav.id) === String(selectedStationId));
      favButton.classList.toggle("active", isFavorite);
    }
    const servicesButton = $("servicesButton");
    if (servicesButton) servicesButton.style.display = "flex";
    const hoursButton = $("hoursButton");
    if (hoursButton) hoursButton.style.display = record.horaires ? "flex" : "none";
    const historyButton = $("historyButton");
    if (historyButton) historyButton.style.display = "flex";

    // Adresse
    const stationInfo = $("stationInfo");
    if (stationInfo) {
      const strong = el("strong", null, record.adresse || "");
      stationInfo.replaceChildren(
        strong,
        document.createElement("br"),
        document.createTextNode(`${record.cp || ""} ${record.ville || ""}, ${record.departement || ""}, ${record.region || ""}`)
      );
    }

    renderFuels(record);
  }

  // Construit toutes les cartes puis remplace d'un coup le contenu :
  // plus d'accumulation de cartes en cas de rafraîchissement.
  function renderFuels(record) {
    const container = $("carburantContainer");
    if (!container) return;

    const indisponibles = record.carburants_indisponibles || [];
    const ruptures = record.carburants_rupture_temporaire || [];
    const fragment = document.createDocumentFragment();

    for (const [champ, { nom, icone, couleur, alias }] of Object.entries(CARBURANTS)) {
      if (ruptures.includes(alias)) {
        const card = el("div", "rupture");
        const type = el("div", "type");
        type.appendChild(icon(icone));
        type.append(` ${nom}`);
        card.append(type, el("div", "message", "Rupture de stock"), el("div", "maj", "Non disponible"));
        fragment.appendChild(card);
        continue;
      }

      if (indisponibles.includes(alias)) continue;

      const prix = record[champ];
      const majIso = record[champ.replace("_prix", "_maj")];

      let majFormatted = "Non disponible";
      if (majIso) {
        majFormatted = new Date(majIso).toLocaleString("fr-FR", {
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
          timeZone: "Europe/Paris"
        });
      }

      const card = el("div", "carburant");
      const type = el("div", "type");
      const fuelIcon = icon(icone);
      fuelIcon.style.color = couleur;
      fuelIcon.style.marginRight = "0.5rem";
      type.append(fuelIcon, nom);
      card.append(
        type,
        el("div", "prix", prix ? `${Number(prix).toFixed(3)} €` : "N/A"),
        el("div", "maj", `Dernière MàJ : ${majFormatted}`)
      );
      fragment.appendChild(card);
    }

    if (!fragment.childNodes.length) {
      fragment.appendChild(buildMessageCard("Aucun carburant disponible", "Cette station n'a pas de prix déclaré."));
    }

    container.replaceChildren(fragment);
  }

  /* ===================================================================
   *  ACTUALISATION (sans recharger la page)
   * =================================================================== */

  // Bouton ↻ : vrai rechargement de la page. Le service worker récupère alors
  // les derniers fichiers sur le serveur (index.html, script.js, styles.css…).
  function refreshPage() {
    const spinner = document.querySelector(".refresh-button i");
    if (spinner) spinner.classList.add("fa-spin");
    location.reload();
  }

  // Met à jour les prix à chaque heure pile
  function actualiserALHeure() {
    const maintenant = new Date();
    const prochaineHeure = new Date(maintenant);
    prochaineHeure.setHours(maintenant.getHours() + 1);
    prochaineHeure.setMinutes(0, 0, 0);

    setTimeout(() => {
      if (selectedStationId) loadStationData({ silent: true });
      checkForAppUpdate();
      actualiserALHeure();
    }, prochaineHeure.getTime() - maintenant.getTime());
  }

  // Au retour dans l'appli (PWA remise au premier plan) : nouvelle version + prix à jour
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    checkForAppUpdate();
    if (selectedStationId && Date.now() - lastLoadTime > REFRESH_AFTER_MS) {
      loadStationData({ silent: true });
    }
  });

  /* ===================================================================
   *  FAVORIS
   * =================================================================== */

  function toggleFavorite() {
    if (!selectedStationId || !currentStationData) return;

    const favorites = getFavorites();
    const favButton = $("favoriteButton");
    const existingIndex = favorites.findIndex((fav) => String(fav.id) === String(selectedStationId));

    if (existingIndex >= 0) {
      favorites.splice(existingIndex, 1);
      if (favButton) favButton.classList.remove("active");
      showSystemMessage("Station retirée des favoris", true);
    } else {
      favorites.push({
        id: selectedStationId,
        name: currentStationData.nom || $("pageTitle").textContent.replace("⛽ Prix Carburants - ", ""),
        address: currentStationData.adresse || "",
        city: currentStationData.ville || ""
      });
      if (favButton) favButton.classList.add("active");
      showSystemMessage("Station ajoutée aux favoris");
    }

    saveFavorites(favorites);
  }

  function showFavorites() {
    const favorites = getFavorites();
    const { content } = createModal("favorites", `⭐ Stations Favorites (${favorites.length})`);

    const list = el("div");
    list.id = "favoritesList";

    if (favorites.length === 0) {
      list.appendChild(el("div", "no-favorites", "Aucune station favorite"));
    } else {
      favorites.forEach((station) => {
        const item = el("div", "favorite-station");
        item.appendChild(el("div", "name", station.name));
        item.appendChild(el("div", "address", `${station.address}, ${station.city}`));
        item.addEventListener("click", () => selectFavorite(station.id));
        list.appendChild(item);
      });
    }

    content.appendChild(list);
  }

  function selectFavorite(stationId) {
    const found = findStation(stationId);
    if (!found) {
      showSystemMessage("Station introuvable", true);
      return;
    }
    selectStationProgrammatically(found.ville, found.station.id);
  }

  /* ===================================================================
   *  CARTE
   *  Une seule requête (par lots de 50) au lieu d'une requête par station
   * =================================================================== */

  const MAP_FIELDS =
    "id,geom,adresse,ville,gazole_prix,e10_prix,carburants_indisponibles,carburants_rupture_temporaire";

  // Couleurs des marqueurs (identiques dans la légende)
  const MAP_STATUS = {
    ok: { color: "#00ffcc", label: "Gazole et SP95-E10 disponibles" },
    partial: { color: "#ffb347", label: "Un des deux carburants en rupture" },
    out: { color: "#ff7b7b", label: "Gazole et SP95-E10 en rupture" }
  };

  // Un carburant est disponible s'il a un prix et n'est ni en rupture ni indisponible
  // (même règle que le texte "Indisponible" de la bulle)
  function isFuelAvailable(record, champ) {
    const alias = CARBURANTS[champ].alias;
    const price = record[champ];
    const ruptures = record.carburants_rupture_temporaire || [];
    const indisponibles = record.carburants_indisponibles || [];
    return price !== null && price !== undefined && !ruptures.includes(alias) && !indisponibles.includes(alias);
  }

  // Statut de la station pour la couleur du marqueur (gazole + SP95-E10)
  function getStationStatus(record) {
    const missing = ["gazole_prix", "e10_prix"].filter((champ) => !isFuelAvailable(record, champ)).length;
    if (missing === 0) return MAP_STATUS.ok;
    if (missing === 1) return MAP_STATUS.partial;
    return MAP_STATUS.out;
  }

  async function fetchStationBatch(ids) {
    const quote = (id) => `"${id}"`;
    const numeric = ids.every((id) => /^\d+$/.test(id));
    // On essaie d'abord avec des nombres (cas habituel), puis avec du texte
    const lists = numeric ? [ids.join(", "), ids.map(quote).join(", ")] : [ids.map(quote).join(", ")];

    for (const list of lists) {
      const params = new URLSearchParams({
        select: MAP_FIELDS,
        where: `id in (${list})`,
        limit: String(ids.length),
        lang: "fr",
        timezone: "Europe/Paris"
      });
      try {
        const res = await fetch(`${API_BASE}?${params.toString()}`, { cache: "no-store" });
        if (res.ok) {
          const data = await res.json();
          return data.results || [];
        }
      } catch (e) {
        // on tente la variante suivante, puis le plan B
      }
    }

    // Plan B : une requête par station (comme avant)
    const singles = await Promise.all(
      ids.map(async (id) => {
        try {
          const params = new URLSearchParams({ select: MAP_FIELDS, refine: `id:${id}`, limit: "1" });
          const res = await fetch(`${API_BASE}?${params.toString()}`, { cache: "no-store" });
          if (!res.ok) return null;
          const data = await res.json();
          return data.results && data.results[0] ? data.results[0] : null;
        } catch (e) {
          return null;
        }
      })
    );
    return singles.filter(Boolean);
  }

  async function loadMapRecords() {
    if (mapCache.records.size && Date.now() - mapCache.time < MAP_CACHE_TTL_MS) {
      return mapCache.records;
    }

    const ids = allStationEntries().map(({ station }) => String(station.id));
    const batches = [];
    for (let i = 0; i < ids.length; i += MAP_BATCH_SIZE) {
      batches.push(ids.slice(i, i + MAP_BATCH_SIZE));
    }

    const results = await Promise.all(batches.map(fetchStationBatch));
    const records = new Map();
    results.flat().forEach((record) => records.set(String(record.id), record));

    mapCache = { time: Date.now(), records };
    return records;
  }

  function buildPriceLine(label, price, available) {
    const line = el("div", "price-line");
    line.append(`${label} : `);
    const hasPrice = available && price !== null && price !== undefined;
    line.appendChild(
      el("span", hasPrice ? "fuel-price" : "fuel-unavailable", hasPrice ? `${Number(price).toFixed(3)} €` : "Indisponible")
    );
    return line;
  }

  function buildPopup(station, ville, record, lat, lon) {
    const container = el("div", "popup-container");

    const header = el("div", "popup-header");
    header.appendChild(el("b", null, record.nom || station.nom));
    header.appendChild(document.createElement("br"));
    header.append(`${record.adresse || ""}, ${record.ville || ville}`);

    const pricesWithLogo = el("div", "popup-prices-with-logo");
    const prices = el("div", "popup-prices");
    prices.appendChild(buildPriceLine("Gazole", record.gazole_prix, isFuelAvailable(record, "gazole_prix")));
    prices.appendChild(buildPriceLine("SP95-E10", record.e10_prix, isFuelAvailable(record, "e10_prix")));
    pricesWithLogo.appendChild(prices);

    if (station.logo) {
      const logoBox = el("div", "popup-logo");
      const img = document.createElement("img");
      img.src = station.logo;
      img.alt = "Logo";
      logoBox.appendChild(img);
      pricesWithLogo.appendChild(logoBox);
    }

    const footer = el("div", "popup-footer");
    const detailsButton = el("button", "popup-button", "Voir détails");
    detailsButton.addEventListener("click", () => selectStationProgrammatically(ville, station.id));
    const goButton = el("button", "popup-button navigate-button", "Y aller");
    goButton.addEventListener("click", () =>
      navigateToStation(lat, lon, `${record.adresse || ""}, ${record.ville || ville}`)
    );
    footer.append(detailsButton, goButton);

    container.append(header, pricesWithLogo, footer);
    return container;
  }

  // Petite légende en haut à droite de la carte
  function addMapLegend(map) {
    const legend = L.control({ position: "topright" });
    legend.onAdd = function () {
      const box = L.DomUtil.create("div", "map-legend");
      box.style.cssText =
        "background:rgba(26,26,26,0.92);color:#fff;border:1px solid #0080ff;border-radius:8px;" +
        "padding:6px 9px;font-size:12px;line-height:1.5;box-shadow:0 0 8px rgba(0,0,0,0.5);";
      Object.values(MAP_STATUS).forEach(({ color, label }) => {
        const row = el("div");
        row.style.cssText = "display:flex;align-items:center;gap:6px;white-space:nowrap;";
        const dot = el("span");
        dot.style.cssText = `display:inline-block;width:12px;height:12px;border-radius:50%;border:1.5px solid #fff;background:${color};flex-shrink:0;`;
        row.append(dot, label);
        box.appendChild(row);
      });
      L.DomEvent.disableClickPropagation(box);
      return box;
    };
    legend.addTo(map);
  }

  function addStationMarkers(map, records) {
    let count = 0;

    allStationEntries().forEach(({ ville, station }) => {
      const record = records.get(String(station.id));
      const geom = record && record.geom;
      if (!geom || typeof geom.lat !== "number" || typeof geom.lon !== "number") {
        console.warn("Coordonnées manquantes pour:", station.nom);
        return;
      }

      const status = getStationStatus(record);
      const customIcon = L.divIcon({
        className: "custom-map-marker",
        html: `<div style="background-color:${status.color}; width:24px; height:24px; border-radius:50%; border:2px solid white; display:flex; align-items:center; justify-content:center; box-shadow:0 0 10px rgba(0,0,0,0.5)">
                 <i class="fa-solid fa-gas-pump" style="color:#1a1a1a; font-size:12px"></i>
               </div>`,
        iconSize: [24, 24],
        iconAnchor: [12, 12]
      });

      L.marker([geom.lat, geom.lon], { title: station.nom, icon: customIcon })
        .addTo(map)
        .bindPopup(buildPopup(station, ville, record, geom.lat, geom.lon));
      count++;
    });

    if (count === 0) showSystemMessage("Aucune station avec coordonnées trouvée", true);
  }

  function showMap() {
    destroyMap();
    document.querySelectorAll(".map-modal").forEach((m) => m.remove());

    const { content } = createModal("map", "🗺️ Carte des stations", destroyMap);

    const mapDiv = el("div");
    mapDiv.id = "map";
    mapDiv.style.cssText = "width:100%;height:75vh;border-radius:8px;";
    content.appendChild(mapDiv);

    const map = L.map(mapDiv).setView([47.75, 7.3], 11);
    activeMap = map;

    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap contributors"
    }).addTo(map);

    // --- Bouton "Se localiser" ---
    let userMarker = null;

    function resetLocateButton() {
      const button = document.querySelector(".leaflet-locate-control .locate-button");
      if (button) {
        button.innerHTML = '<i class="fa-solid fa-location-crosshairs"></i>';
        button.style.opacity = "1";
      }
    }

    function locateUser() {
      if (!navigator.geolocation) {
        showSystemMessage("Géolocalisation non supportée", true);
        return;
      }

      const locateButton = document.querySelector(".leaflet-locate-control .locate-button");
      if (locateButton) {
        locateButton.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
        locateButton.style.opacity = "0.8";
      }

      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (activeMap !== map) return; // la carte a été fermée entre-temps
          const lat = pos.coords.latitude;
          const lon = pos.coords.longitude;

          map.flyTo([lat, lon], 13, { duration: 1, easeLinearity: 0.25 });

          if (userMarker) map.removeLayer(userMarker);
          userMarker = L.circleMarker([lat, lon], {
            radius: 8,
            fillColor: "#3388ff",
            color: "#fff",
            weight: 2,
            opacity: 1,
            fillOpacity: 0.9
          })
            .addTo(map)
            .bindPopup("<b>📍 Vous êtes ici</b>", { className: "user-location-popup" });

          setTimeout(() => {
            if (activeMap !== map) return;
            resetLocateButton();
            userMarker.openPopup();
          }, 1000);
        },
        (err) => {
          console.warn("Géolocalisation refusée :", err.message);
          showSystemMessage("Géolocalisation refusée", true);
          resetLocateButton();
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
      );
    }

    const locateControl = L.control({ position: "topleft" });
    locateControl.onAdd = function () {
      const div = L.DomUtil.create("div", "leaflet-bar leaflet-control leaflet-locate-control");
      div.innerHTML = `
        <a href="#" title="Se localiser" class="locate-button">
          <i class="fa-solid fa-location-crosshairs"></i>
        </a>`;
      div.onclick = function (e) {
        L.DomEvent.stopPropagation(e);
        L.DomEvent.preventDefault(e);
        locateUser();
      };
      return div;
    };
    locateControl.addTo(map);
    addMapLegend(map);

    locateUser();

    // --- Marqueurs : UNE requête (par lots) pour toutes les stations ---
    loadMapRecords()
      .then((records) => {
        if (activeMap !== map) return;
        addStationMarkers(map, records);
      })
      .catch((err) => {
        console.error("Erreur chargement des stations de la carte :", err);
        if (activeMap === map) showSystemMessage("Impossible de charger les stations", true);
      });
  }

  /* ===================================================================
   *  NAVIGATION (Google Maps / Apple Plans / Waze)
   * =================================================================== */

  function navigateToStation(lat, lon, address) {
    const navigationPreference = localStorage.getItem("navigationPreference");
    if (navigationPreference) {
      openNavigationApp(lat, lon, address, navigationPreference);
    } else {
      showNavigationChoiceModal(lat, lon, address);
    }
  }

  function showNavigationChoiceModal(lat, lon, address) {
    const { modal, content } = createModal("navigation", "Choisir une application de navigation");

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id = "rememberChoice";

    const options = el("div", "navigation-options");
    [
      ["google", "fa-brands fa-google", "Google Maps"],
      ["apple", "fa-brands fa-apple", "Apple Plans"],
      ["waze", "fa-brands fa-waze", "Waze"]
    ].forEach(([app, iconClasses, label]) => {
      const button = el("button", "navigation-option");
      button.append(icon(iconClasses), ` ${label}`);
      button.addEventListener("click", () => {
        if (checkbox.checked) localStorage.setItem("navigationPreference", app);
        openNavigationApp(lat, lon, address, app);
        modal.remove();
      });
      options.appendChild(button);
    });

    const remember = el("div", "navigation-remember");
    const rememberLabel = el("label", null, "Se souvenir de mon choix");
    rememberLabel.htmlFor = "rememberChoice";
    remember.append(checkbox, rememberLabel);

    content.append(options, remember);
  }

  function openNavigationApp(lat, lon, address, app) {
    let url;
    if (app === "google") {
      url = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}&travelmode=driving`;
    } else if (app === "apple") {
      url = `https://maps.apple.com/?daddr=${lat},${lon}&dirflg=d&t=m`;
    } else if (app === "waze") {
      url = `https://www.waze.com/ul?ll=${lat},${lon}&navigate=yes`;
    }

    if (!url) {
      // préférence enregistrée invalide : on la supprime et on redemande
      localStorage.removeItem("navigationPreference");
      showNavigationChoiceModal(lat, lon, address);
      return;
    }
    window.open(url, "_blank");
  }

  /* ===================================================================
   *  SERVICES
   * =================================================================== */

  function showServices() {
    if (!currentStationData || !currentStationData.services_service) {
      showSystemMessage("Aucune information de service disponible pour cette station", true);
      return;
    }

    const services = currentStationData.services_service;
    const { content } = createModal("services", `✅ Services - ${currentStationData.nom}`);

    if (services.length === 0) {
      content.appendChild(el("div", "no-services", "Aucun service disponible"));
      return;
    }

    const grid = el("div", "services-grid");
    services.forEach((service) => {
      const item = el("div", "service-item");
      const iconBox = el("div", "service-icon");
      iconBox.style.color = getServiceColor(service);
      iconBox.appendChild(icon(getServiceIcon(service)));
      item.append(iconBox, el("div", "service-name", service));
      grid.appendChild(item);
    });
    content.appendChild(grid);
  }

  /* ===================================================================
   *  HORAIRES
   * =================================================================== */

  function formatHeure(value) {
    return String(value ?? "").replace(".", "h");
  }

  function parseHoraires(horairesData) {
    try {
      const horaires = typeof horairesData === "string" ? JSON.parse(horairesData) : horairesData;
      const result = {
        automate24: horaires["@automate-24-24"] === "1",
        jours: []
      };

      const jours = Array.isArray(horaires.jour) ? horaires.jour : horaires.jour ? [horaires.jour] : [];

      jours.forEach((jour) => {
        const ferme = jour["@ferme"] === "1";
        let horaireText = "";

        if (ferme) {
          horaireText = "Fermé";
        } else if (jour.horaire) {
          const horaire = jour.horaire;
          if (Array.isArray(horaire)) {
            // Plusieurs créneaux (ex : dimanche)
            horaireText = horaire
              .map((h) => `${formatHeure(h["@ouverture"])}-${formatHeure(h["@fermeture"])}`)
              .join(" et ");
          } else {
            horaireText = `${formatHeure(horaire["@ouverture"])} - ${formatHeure(horaire["@fermeture"])}`;
          }
        } else {
          horaireText = "Horaires non précisés";
        }

        result.jours.push({ nom: jour["@nom"], horaire: horaireText, ferme });
      });

      return result;
    } catch (error) {
      console.error("Erreur parsing horaires:", error);
      return null;
    }
  }

  function showHours() {
    if (!currentStationData || !currentStationData.horaires) {
      showSystemMessage("Aucune information d'horaire disponible pour cette station", true);
      return;
    }

    const horaires = parseHoraires(currentStationData.horaires);
    if (!horaires) {
      showSystemMessage("Erreur lors du chargement des horaires", true);
      return;
    }

    const { content } = createModal("hours", `🕒 Horaires - ${currentStationData.nom}`);

    if (horaires.automate24) {
      content.appendChild(el("div", "hours-automate", "⏳💳 Automate CB 24h/24 disponible"));
    }

    const list = el("div", "hours-list");
    horaires.jours.forEach((jour) => {
      const row = el("div", "hours-day");
      row.appendChild(el("span", "hours-day-name", jour.nom));
      row.appendChild(el("span", "hours-day-time", `${jour.ferme ? "❌" : "✅"} ${jour.horaire}`));
      list.appendChild(row);
    });
    content.appendChild(list);

    const disclaimer = el("div", "hours-disclaimer");
    const small = el("small");
    small.append(
      "⚠️ Les horaires affichés peuvent ne pas être à jour ou être erronés.",
      document.createElement("br"),
      "Nous vous recommandons de consulter le site web officiel de la station pour confirmation."
    );
    disclaimer.appendChild(small);
    content.appendChild(disclaimer);
  }

  /* ===================================================================
   *  HISTORIQUE DES PRIX
   *  Données : historique/<id>.json (écrites par le robot GitHub Actions)
   *  Graphique : Chart.js, hébergé dans le dépôt (chart.umd.min.js),
   *  chargé seulement à l'ouverture de l'historique.
   * =================================================================== */

  const HISTORY_DIR = "historique/";
  const CHART_LIB = "chart.umd.min.js";
  const HISTORY_PERIODS = [
    { label: "7 j", days: 7 },
    { label: "30 j", days: 30 },
    { label: "90 j", days: 90 },
    { label: "Tout", days: 0 }
  ];
  const DAY_MS = 86400000;
  const TOOLTIP_STEP_MS = 10 * 60 * 1000; // l'heure de l'info-bulle avance par pas de 10 minutes
  const FUEL_SHORT = { gazole: "Gazole", e85: "E85", gplc: "GPLc", e10: "E10", sp98: "SP98", sp95: "SP95" };

  function toList(value) {
    if (Array.isArray(value)) return value;
    if (typeof value === "string") return value.split(/[,;]\s*/).filter(Boolean);
    return [];
  }

  let chartLibPromise = null;
  let historyChart = null;

  function loadChartLibrary() {
    if (window.Chart) return Promise.resolve();
    if (!chartLibPromise) {
      chartLibPromise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = CHART_LIB;
        script.onload = () => resolve();
        script.onerror = () => {
          chartLibPromise = null;
          reject(new Error("Chart.js introuvable"));
        };
        document.head.appendChild(script);
      });
    }
    return chartLibPromise;
  }

  function destroyHistoryChart() {
    if (historyChart) {
      historyChart.destroy();
      historyChart = null;
    }
  }

  // Style de la fenêtre d'historique (injecté ici pour ne pas toucher à styles.css)
  function injectHistoryStyles() {
    if ($("history-styles")) return;
    const style = document.createElement("style");
    style.id = "history-styles";
    style.textContent = `
      .floating-buttons button.history-button { background-color: rgba(0, 200, 120, 0.5) !important; }
      .floating-buttons button.history-button:hover { background-color: rgba(0, 200, 120, 0.8) !important; }

      .history-modal {
        position: fixed; top: 0; left: 0; width: 100%; height: 100%;
        background-color: rgba(0, 0, 0, 0.8); z-index: 10000;
        display: flex; justify-content: center; align-items: center;
        padding: 20px; box-sizing: border-box;
      }
      .history-content {
        background: linear-gradient(160deg, #222, #333);
        border: 2px solid #00ffcc; border-radius: 15px; padding: 1.2rem;
        width: 95vw; max-width: 760px; max-height: 90vh; overflow-y: auto;
        box-shadow: 0 0 20px #00ffcc66; margin: auto; box-sizing: border-box;
        animation: fadeInScale 0.3s ease-out forwards; color: #fff;
      }
      .history-content h2 { color: #00ffcc; margin: 0 0 1rem; text-align: center; font-size: 1.3rem; padding: 0 30px; }
      .close-history {
        position: absolute; top: 10px; right: 10px; background: none; border: none;
        color: #aaa; font-size: 1.8rem; cursor: pointer; transition: color 0.2s;
        width: 40px; height: 40px; display: flex; align-items: center; justify-content: center;
        border-radius: 50%;
      }
      .close-history:hover { color: #fff; background: rgba(255, 255, 255, 0.1); }

      .history-chips { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
      .history-chip {
        flex: 1 1 105px; border: 2px solid var(--c); border-radius: 12px;
        padding: 6px 10px; background: rgba(255, 255, 255, 0.05); color: #fff;
        cursor: pointer; text-align: left; font: inherit; transition: opacity 0.2s, background 0.2s;
      }
      .history-chip:hover { background: rgba(255, 255, 255, 0.12); }
      .history-chip.off { opacity: 0.4; border-style: dashed; }
      .history-chip .chip-name { font-size: 0.8rem; color: #ccc; }
      .history-chip .chip-price { font-size: 1.05rem; font-weight: bold; white-space: nowrap; }
      .history-chip .chip-trend { font-size: 0.75rem; margin-left: 4px; white-space: nowrap; }
      .history-chip .chip-trend.up { color: #ff7b7b; }
      .history-chip .chip-trend.down { color: #5dffb0; }
      .history-chip .chip-range { font-size: 0.72rem; color: #aaa; margin-top: 2px; }
      .history-chip.nodata { border-style: dashed; cursor: default; }
      .history-chip.nodata:hover { background: rgba(255, 255, 255, 0.05); }
      .history-chip.nodata .chip-price { color: #ff7b7b; }

      .history-periods { display: flex; gap: 8px; justify-content: center; margin-bottom: 10px; }
      .history-periods button {
        border: 1px solid #00ffcc; background: transparent; color: #00ffcc; border-radius: 999px;
        padding: 5px 14px; cursor: pointer; font: inherit; font-size: 0.9rem; transition: all 0.2s;
      }
      .history-periods button.active { background: #00ffcc; color: #1a1a1a; font-weight: bold; }

      .history-chart { position: relative; height: 320px; }
      .history-info { color: #aaa; font-size: 0.78rem; margin-top: 10px; text-align: center; line-height: 1.4; }
      .history-empty { text-align: center; padding: 1.5rem 0.5rem; color: #ddd; line-height: 1.5; }
      @media (max-width: 480px) { .history-chart { height: 260px; } .history-content { padding: 1rem 0.8rem; } }
    `;
    document.head.appendChild(style);
  }

  // Ajoute le bouton "Historique" aux boutons flottants (copie du bouton Horaires)
  function ensureHistoryButton() {
    if ($("historyButton")) return;
    const model = $("hoursButton");
    if (!model || !model.parentNode) return;

    injectHistoryStyles();
    const button = model.cloneNode(false);
    button.id = "historyButton";
    button.removeAttribute("onclick");
    button.classList.remove("visible");
    button.classList.add("history-button");
    button.title = "Historique des prix";
    button.setAttribute("aria-label", "Historique des prix");
    button.innerHTML = '<i class="fa-solid fa-chart-line"></i>';
    button.style.display = "none";
    button.addEventListener("click", showHistory);
    model.after(button);
  }

  /* ----- Formats ----- */

  function fmtPrice(value) {
    return `${value.toFixed(3).replace(".", ",")} €`;
  }

  function fmtDelta(value) {
    return `${value > 0 ? "+" : "−"}${Math.abs(value).toFixed(3).replace(".", ",")}`;
  }

  function fmtDateTime(ms) {
    return new Date(ms).toLocaleString("fr-FR", {
      weekday: "short",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  function fmtShort(ms) {
    return new Date(ms).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  function hexToRgba(hex, alpha) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }

  /* ----- Calculs sur une série brute : [{ t (ms), p (prix ou null) }] ----- */

  // Dernier point dont la date est <= x
  function lastIndexAtOrBefore(points, x) {
    let lo = 0;
    let hi = points.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (points[mid].t <= x) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found;
  }

  // Valeur en vigueur à l'instant x : { p, t, prev } ou null si avant le premier point
  // prev = dernier prix DIFFÉRENT du prix en vigueur (c'est de lui que vient la variation affichée)
  function valueAt(points, x) {
    const i = lastIndexAtOrBefore(points, x);
    if (i < 0) return null;
    const current = points[i].p;
    let prev = null;
    for (let j = i - 1; j >= 0; j--) {
      if (points[j].p !== null && points[j].p !== current) {
        prev = points[j].p;
        break;
      }
    }
    return { p: current, t: points[i].t, prev };
  }

  // Min / max du prix sur [from, to] (en comptant le prix déjà en vigueur à "from")
  // + la date à laquelle chaque extrême a été atteint (pour écrire "de X à Y" dans l'ordre chronologique)
  function rangeStats(points, from, to) {
    const candidates = [];
    const start = valueAt(points, from);
    if (start && start.p !== null) candidates.push({ p: start.p, t: from });
    points.forEach((pt) => {
      if (pt.t >= from && pt.t <= to && pt.p !== null) candidates.push({ p: pt.p, t: pt.t });
    });
    if (!candidates.length) return null;
    let min = candidates[0];
    let max = candidates[0];
    candidates.forEach((c) => {
      if (c.p < min.p) min = c;
      if (c.p > max.p) max = c;
    });
    return { min: min.p, max: max.p, tMin: min.t, tMax: max.t };
  }

  // Points pour Chart.js : on prolonge chaque palier jusqu'au changement suivant,
  // jusqu'à "maintenant", ou jusqu'au début d'une rupture (la courbe s'interrompt).
  function toChartData(points, nowMs) {
    const data = [];
    let previous = null;
    points.forEach((pt) => {
      if (pt.p === null) {
        if (previous !== null) data.push({ x: pt.t, y: previous });
        data.push({ x: pt.t, y: null });
      } else {
        data.push({ x: pt.t, y: pt.p });
      }
      previous = pt.p;
    });
    if (previous !== null) data.push({ x: nowMs, y: previous });
    return data;
  }

  // Graduations alignées sur des heures / jours "ronds"
  function buildTicks(min, max) {
    const span = max - min;
    const ticks = [];
    let step;
    let start;
    if (span <= 2 * DAY_MS) {
      const hours = span <= 12 * 3600000 ? 2 : span <= DAY_MS ? 4 : 6;
      step = hours * 3600000;
      const d = new Date(min);
      d.setMinutes(0, 0, 0);
      d.setHours(Math.ceil((d.getHours() + (d.getTime() < min ? 1 : 0)) / hours) * hours);
      start = d.getTime();
    } else {
      const days = Math.max(1, Math.ceil(span / DAY_MS / 6));
      step = days * DAY_MS;
      const d = new Date(min);
      d.setHours(0, 0, 0, 0);
      if (d.getTime() < min) d.setDate(d.getDate() + 1);
      start = d.getTime();
    }
    for (let t = start; t <= max; t += step) ticks.push({ value: t });
    return ticks;
  }

  function fmtTick(value, span) {
    const d = new Date(value);
    if (span <= 2 * DAY_MS) return d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    return d.toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" });
  }

  /* ----- Mode d'interaction Chart.js : valeur en vigueur sous le curseur ----- */
  // Les prix changent par paliers : au survol on affiche le prix valable à cette
  // date (et non le point le plus proche, qui pourrait être le changement suivant).
  function registerHistoryInteraction() {
    if (window.Chart.Interaction.modes.stepAt) return;

    window.Chart.Interaction.modes.stepAt = function (chart, e) {
      const position = window.Chart.helpers.getRelativePosition(e, chart);
      const xValue = chart.scales.x.getValueForPixel(position.x);
      chart.$cursorX = xValue;

      const items = [];
      chart.data.datasets.forEach((dataset, datasetIndex) => {
        if (!chart.isDatasetVisible(datasetIndex)) return;
        const index = lastIndexAtOrBefore(
          dataset.data.map((d) => ({ t: d.x })),
          xValue
        );
        const meta = chart.getDatasetMeta(datasetIndex);
        if (index >= 0 && meta.data[index]) items.push({ element: meta.data[index], datasetIndex, index });
      });
      return items;
    };

    // L'info-bulle s'accroche sur les courbes (hauteur moyenne des points actifs), pas sur la souris
    window.Chart.Tooltip.positioners.cursor = function (elements, eventPosition) {
      const ys = elements.map((item) => item.element.y).filter((y) => Number.isFinite(y));
      const y = ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : eventPosition.y;
      return { x: eventPosition.x, y };
    };
  }

  // Quand plusieurs carburants ont EXACTEMENT le même prix, leurs courbes se superposent et
  // on n'en voit qu'une. On redessine alors ces tronçons en pointillés de couleurs alternées.
  function drawOverlaps(chart) {
    const { ctx, chartArea, scales } = chart;
    const visible = chart.data.datasets.filter((d, i) => chart.isDatasetVisible(i));
    if (visible.length < 2) return;

    const xMin = scales.x.min;
    const xMax = scales.x.max;
    const times = new Set([xMin, xMax]);
    visible.forEach((dataset) => {
      dataset.raw.forEach((pt) => {
        if (pt.t > xMin && pt.t < xMax) times.add(pt.t);
      });
    });
    const sorted = [...times].sort((a, b) => a - b);

    const dash = 7;
    ctx.save();
    ctx.beginPath();
    ctx.rect(chartArea.left, chartArea.top, chartArea.right - chartArea.left, chartArea.bottom - chartArea.top);
    ctx.clip();
    ctx.lineWidth = 2.5;
    ctx.lineCap = "butt";

    for (let k = 0; k < sorted.length - 1; k++) {
      const t0 = sorted[k];
      const t1 = sorted[k + 1];

      // carburants regroupés par prix identique sur cet intervalle
      const groups = new Map();
      visible.forEach((dataset) => {
        const v = valueAt(dataset.raw, t0);
        if (!v || v.p === null) return;
        const key = v.p.toFixed(3);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(dataset);
      });

      groups.forEach((members, key) => {
        if (members.length < 2) return;
        const y = scales.y.getPixelForValue(Number(key));
        const x0 = scales.x.getPixelForValue(t0);
        const x1 = scales.x.getPixelForValue(t1);
        const count = members.length;
        const period = dash * count;

        members.forEach((dataset, i) => {
          ctx.beginPath();
          ctx.setLineDash([dash, dash * (count - 1)]);
          // phase liée à la position pour que les couleurs s'alternent sans coupure d'un tronçon à l'autre
          ctx.lineDashOffset = (((x0 - i * dash) % period) + period) % period;
          ctx.strokeStyle = dataset.borderColor;
          ctx.moveTo(x0, y);
          ctx.lineTo(x1, y);
          ctx.stroke();
        });
      });
    }
    ctx.restore();
  }

  // Pointillés alternés + trait vertical + un point sur chaque courbe, à l'endroit du curseur
  const historyCrosshair = {
    id: "historyCrosshair",
    afterDatasetsDraw(chart) {
      drawOverlaps(chart);

      const active = chart.tooltip && chart.tooltip.getActiveElements();
      if (!active || !active.length || chart.$cursorX === undefined) return;

      const { ctx, chartArea, scales } = chart;
      const x = scales.x.getPixelForValue(chart.$cursorX);
      if (x < chartArea.left || x > chartArea.right) return;

      ctx.save();
      ctx.strokeStyle = "rgba(255, 255, 255, 0.35)";
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x, chartArea.top);
      ctx.lineTo(x, chartArea.bottom);
      ctx.stroke();
      ctx.setLineDash([]);

      active.forEach(({ datasetIndex, element }) => {
        const dataset = chart.data.datasets[datasetIndex];
        const current = valueAt(dataset.raw, chart.$cursorX);
        if (!current || current.p === null || !Number.isFinite(element.y)) return;
        // hauteur réellement dessinée de la courbe à cet endroit
        ctx.beginPath();
        ctx.arc(x, element.y, 5, 0, Math.PI * 2);
        ctx.fillStyle = dataset.borderColor;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#fff";
        ctx.stroke();
      });
      ctx.restore();
    }
  };

  /* ----- Fenêtre ----- */

  async function fetchHistory(stationId) {
    const res = await fetch(`${HISTORY_DIR}${encodeURIComponent(stationId)}.json`, { cache: "no-store" });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  function showHistoryMessage(body, title, text) {
    const box = el("div", "history-empty");
    box.appendChild(el("strong", null, title));
    box.appendChild(document.createElement("br"));
    box.append(text);
    body.replaceChildren(box);
  }

  async function showHistory() {
    if (!selectedStationId) {
      showSystemMessage("Sélectionne d'abord une station", true);
      return;
    }
    injectHistoryStyles();

    const stationId = selectedStationId;
    const found = findStation(stationId);
    const { modal, content } = createModal("history", `📈 Historique - ${found ? found.station.nom : ""}`, destroyHistoryChart);

    const body = el("div");
    body.appendChild(buildLoading("Chargement", "history-info"));
    content.appendChild(body);

    try {
      const history = await fetchHistory(stationId);
      if (!document.body.contains(modal)) return;

      const hasCurves =
        !!history &&
        !!history.carburants &&
        Object.values(history.carburants).some((points) => points.some((pt) => pt[1] !== null));
      const ruptures = getRuptureAliases(stationId);

      if (!hasCurves && !ruptures.length) {
        showHistoryMessage(
          body,
          "Pas encore d'historique pour cette station",
          "Les prix sont enregistrés automatiquement plusieurs fois par jour. Reviens dans quelques jours."
        );
        return;
      }

      if (hasCurves) {
        await loadChartLibrary();
        if (!document.body.contains(modal)) return;
      }
      renderHistory(body, history || { carburants: {} }, ruptures);
    } catch (err) {
      console.error("Erreur historique :", err);
      if (document.body.contains(modal)) {
        showHistoryMessage(body, "Impossible de charger l'historique", "Vérifie ta connexion puis réessaie.");
      }
    }
  }

  // Carburants actuellement en rupture de stock (données déjà chargées pour la station affichée)
  function getRuptureAliases(stationId) {
    if (!currentStationData || String(currentStationData.id) !== String(stationId)) return [];
    return toList(currentStationData.carburants_rupture_temporaire);
  }

  function renderHistory(body, history, ruptures) {
    destroyHistoryChart();

    const nowMs = Date.now();

    // Carburants dans l'ordre habituel : avec courbe, ou "Indisponible" sans courbe
    const fuels = []; // avec courbe
    const entries = []; // toutes les cartes, dans l'ordre
    Object.entries(CARBURANTS).forEach(([champ, info]) => {
      const key = champ.replace("_prix", "");
      const points = history.carburants[key];
      const hasPrice = !!points && points.some((pt) => pt[1] !== null);
      const inRupture = ruptures.includes(info.alias);

      if (hasPrice) {
        const fuel = {
          key,
          nom: info.nom,
          court: FUEL_SHORT[key] || info.nom,
          color: info.couleur,
          inRupture,
          raw: points.map(([t, p]) => ({ t: t * 1000, p }))
        };
        fuels.push(fuel);
        entries.push(fuel);
      } else if (inRupture) {
        entries.push({ key, nom: info.nom, color: info.couleur, noCurve: true });
      }
    });

    // --- Structure ---
    const chips = el("div", "history-chips");
    const periods = el("div", "history-periods");
    const chartBox = el("div", "history-chart");
    const info = el("div", "history-info");

    if (!fuels.length) {
      // Aucun prix enregistré : seulement les cartes "Indisponible"
      entries.forEach((entry) => chips.appendChild(buildUnavailableChip(entry)));
      info.append("Ces carburants sont en rupture de stock : aucun prix à tracer pour le moment.");
      body.replaceChildren(chips, info);
      return;
    }

    registerHistoryInteraction();

    const canvas = document.createElement("canvas");
    chartBox.appendChild(canvas);
    const firstMs = Math.min(...fuels.map((f) => f.raw[0].t));
    let periodDays = 30;

    info.append(
      `Historique enregistré depuis le ${new Date(firstMs).toLocaleDateString("fr-FR")}.`,
      document.createElement("br"),
      "Le prix reste identique jusqu'au changement suivant (courbe en escalier). Touche ou survole le graphique pour voir un prix à une date précise. Quand deux carburants ont le même prix, leurs courbes se superposent en pointillés de couleurs alternées."
    );
    body.replaceChildren(chips, periods, chartBox, info);

    // --- Graphique ---
    const datasets = fuels.map((fuel) => ({
      label: fuel.court,
      raw: fuel.raw,
      data: toChartData(fuel.raw, nowMs),
      parsing: false,
      // "before" = le prix reste celui du point précédent jusqu'au changement suivant
      // (dans Chart.js, "after" dessinerait le NOUVEAU prix trop tôt)
      stepped: "before",
      borderColor: fuel.color,
      borderWidth: 2.5,
      pointRadius: 0,
      pointHoverRadius: 0,
      spanGaps: false,
      fill: false,
      backgroundColor: (ctx) => {
        const area = ctx.chart.chartArea;
        if (!area) return hexToRgba(fuel.color, 0.1);
        const gradient = ctx.chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
        gradient.addColorStop(0, hexToRgba(fuel.color, 0.28));
        gradient.addColorStop(1, hexToRgba(fuel.color, 0));
        return gradient;
      }
    }));

    window.Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
    window.Chart.defaults.color = "#ccc";

    const chart = new window.Chart(canvas, {
      type: "line",
      data: { datasets },
      plugins: [historyCrosshair],
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 800, easing: "easeOutQuart" },
        interaction: { mode: "stepAt", intersect: false },
        layout: { padding: { right: 6 } },
        scales: {
          x: {
            type: "linear",
            grid: { color: "rgba(255, 255, 255, 0.06)" },
            ticks: {
              maxRotation: 0,
              callback: function (value) {
                return fmtTick(value, this.max - this.min);
              }
            },
            afterBuildTicks: (axis) => {
              axis.ticks = buildTicks(axis.min, axis.max);
            }
          },
          y: {
            grid: { color: "rgba(255, 255, 255, 0.08)" },
            ticks: { maxTicksLimit: 6, callback: (value) => `${Number(value).toFixed(2).replace(".", ",")} €` }
          }
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            position: "cursor",
            animation: { duration: 80 },
            backgroundColor: "rgba(20, 20, 20, 0.95)",
            borderColor: "#00ffcc",
            borderWidth: 1,
            titleColor: "#00ffcc",
            bodyColor: "#fff",
            padding: 8,
            cornerRadius: 8,
            boxPadding: 3,
            displayColors: true,
            callbacks: {
              // date arrondie à 10 minutes
              title: (items) =>
                items.length ? fmtDateTime(Math.round(items[0].chart.$cursorX / TOOLTIP_STEP_MS) * TOOLTIP_STEP_MS) : "",
              // une seule ligne courte par carburant
              label: (item) => {
                const current = valueAt(item.dataset.raw, item.chart.$cursorX);
                if (!current) return `${item.dataset.label} : -`;
                if (current.p === null) return `${item.dataset.label} : indisponible`;
                let line = `${item.dataset.label} : ${fmtPrice(current.p)}`;
                if (current.prev !== null && current.prev !== current.p) {
                  line += ` (${fmtDelta(current.p - current.prev)})`;
                }
                return line;
              }
            }
          }
        }
      }
    });
    historyChart = chart;

    // --- Échelles selon la période et les courbes VISIBLES ---
    function applyScales() {
      const visible = fuels.filter((f, i) => chart.isDatasetVisible(i));
      // le début du graphique suit les courbes affichées (un carburant masqué ne fixe plus l'échelle des dates)
      const startMs = visible.length ? Math.min(...visible.map((f) => f.raw[0].t)) : firstMs;

      const xMax = nowMs;
      let xMin = periodDays ? nowMs - periodDays * DAY_MS : startMs;
      xMin = Math.max(xMin, startMs - (xMax - startMs) * 0.03);
      if (xMax - xMin < 3600000) xMin = xMax - 3600000;

      let lo = Infinity;
      let hi = -Infinity;
      chart.data.datasets.forEach((dataset, i) => {
        if (!chart.isDatasetVisible(i)) return;
        const stats = rangeStats(dataset.raw, xMin, xMax);
        if (stats) {
          lo = Math.min(lo, stats.min);
          hi = Math.max(hi, stats.max);
        }
      });
      if (lo === Infinity) {
        lo = 1;
        hi = 2;
      }
      const span = hi - lo;
      const step = span > 0.3 ? 0.1 : span > 0.1 ? 0.05 : 0.02;
      const pad = Math.max(span * 0.1, 0.005);

      // Le dégradé sous la courbe n'est affiché que s'il n'y a qu'une courbe (sinon ça se mélange)
      chart.data.datasets.forEach((dataset) => {
        dataset.fill = visible.length === 1;
      });

      chart.options.scales.x.min = xMin;
      chart.options.scales.x.max = xMax;
      chart.options.scales.y.min = Math.max(0, Math.floor((lo - pad) / step + 1e-9) * step);
      chart.options.scales.y.max = Math.ceil((hi + pad) / step - 1e-9) * step;
      chart.update();
      renderChips(xMin, xMax);
    }

    // --- Cartes par carburant (résumé + légende cliquable) ---
    function renderChips(xMin, xMax) {
      chips.replaceChildren();
      entries.forEach((entry) => {
        if (entry.noCurve) {
          chips.appendChild(buildUnavailableChip(entry));
          return;
        }

        const index = fuels.indexOf(entry);
        const chip = el("button", "history-chip");
        chip.type = "button";
        chip.style.setProperty("--c", entry.color);
        if (!chart.isDatasetVisible(index)) chip.classList.add("off");

        const last = entry.raw[entry.raw.length - 1];
        const current = valueAt(entry.raw, nowMs);
        chip.appendChild(el("div", "chip-name", entry.nom));

        const unavailable = last.p === null || entry.inRupture;
        const priceLine = el("div", "chip-price", unavailable ? "Indisponible" : fmtPrice(last.p));
        if (!unavailable && current && current.p !== null && current.prev !== null && current.prev !== current.p) {
          const delta = current.p - current.prev;
          priceLine.appendChild(el("span", `chip-trend ${delta > 0 ? "up" : "down"}`, `${delta > 0 ? "↑" : "↓"} ${fmtDelta(delta)}`));
        }
        chip.appendChild(priceLine);

        // Même source que la flèche : le dernier changement de prix (ancien prix -> prix actuel)
        let text;
        if (unavailable) {
          const lastPrice = [...entry.raw].reverse().find((pt) => pt.p !== null);
          text = lastPrice ? `dernier prix : ${fmtPrice(lastPrice.p)}` : "";
        } else if (current && current.prev !== null) {
          text = `de ${current.prev.toFixed(3).replace(".", ",")} à ${fmtPrice(current.p)}`;
        } else {
          text = "prix stable";
        }
        if (text) chip.appendChild(el("div", "chip-range", text));

        chip.addEventListener("click", () => {
          chart.setDatasetVisibility(index, !chart.isDatasetVisible(index));
          applyScales();
        });
        chips.appendChild(chip);
      });
    }

    // --- Boutons de période ---
    HISTORY_PERIODS.forEach((period) => {
      const button = el("button", period.days === periodDays ? "active" : "", period.label);
      button.type = "button";
      button.addEventListener("click", () => {
        periodDays = period.days;
        periods.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === button));
        applyScales();
      });
      periods.appendChild(button);
    });

    // E85 (~0,85 €) et GPLc (~0,90 €) écraseraient l'échelle des autres carburants (~1,70 €) :
    // on les masque au départ quand il y a au moins deux autres carburants. Un appui sur leur carte les affiche.
    const others = fuels.filter((f) => f.key !== "e85" && f.key !== "gplc").length;
    if (others >= 2) {
      fuels.forEach((fuel, i) => {
        if (fuel.key === "e85" || fuel.key === "gplc") chart.setDatasetVisibility(i, false);
      });
    }

    applyScales();
  }

  // Carte d'un carburant en rupture de stock : pas de courbe, juste "Indisponible"
  function buildUnavailableChip(entry) {
    const chip = el("div", "history-chip nodata");
    chip.style.setProperty("--c", entry.color);
    chip.appendChild(el("div", "chip-name", entry.nom));
    chip.appendChild(el("div", "chip-price", "Indisponible"));
    chip.appendChild(el("div", "chip-range", "rupture de stock"));
    return chip;
  }

  /* ===================================================================
   *  INITIALISATION
   * =================================================================== */

  function initApp() {
    registerServiceWorker();
    ensureHistoryButton();
    createVilleEtStationSelectors();

    if (selectedStationId) {
      loadStationData();
    } else {
      resetDisplay();
    }

    initFloatingButtons();

    const favoritesButton = $("favoritesButton");
    if (favoritesButton) favoritesButton.style.display = "flex";

    actualiserALHeure();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initApp);
  } else {
    initApp();
  }

  // Fonctions appelées par les onclick="..." de index.html
  Object.assign(window, {
    refreshPage,
    toggleFavorite,
    showFavorites,
    showMap,
    showServices,
    showHours,
    showHistory
  });
})();