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
  // prefix : "favorites" | "services" | "hours" | "map" | "navigation"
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
    ["favoriteButton", "servicesButton", "hoursButton"].forEach((id) => {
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
      container.replaceChildren(el("div", "maj", "Chargement des prix…"));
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
   *  INITIALISATION
   * =================================================================== */

  function initApp() {
    registerServiceWorker();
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
    showHours
  });
})();