// Catalogue Apple Music via l'API publique iTunes (gratuite, sans clé).
// Les identifiants d'artistes sont les mêmes que ceux d'Apple Music.
// Module partagé : utilisé par l'app (navigateur), le robot GitHub et le Worker.
// (Apple bloque les serveurs Cloudflare : le Worker n'appelle jamais Apple, il n'utilise que filterRecent.)

const ITUNES = "https://itunes.apple.com";

const simplify = (s) => String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "");

async function getJSON(url) {
  const res = await fetch(url); // pas d'en-tête perso : sinon le navigateur ferait une requête CORS préalable
  if (!res.ok) throw new Error(`Apple Music ne répond pas (${res.status})`);
  return res.json();
}

const chunks = (list, size) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

const words = (s) => String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/**
 * Recherche d'artistes, les plus évidents d'abord.
 * Apple classe mal les homonymes : on croise sa liste d'artistes avec une recherche de titres
 * (un artiste dont les titres sortent en tête est populaire pour ce qu'on a tapé).
 */
/** Recherche parmi les artistes suivis : ceux dont le nom commence par le texte d'abord, puis ceux qui le contiennent. */
export function searchFollowed(list, term) {
  const t = simplify(term);
  if (!t) return [];
  return list
    .map((a) => ({ a, n: simplify(a.name) }))
    .filter(({ n }) => n.includes(t))
    .sort((x, y) => (y.n.startsWith(t) - x.n.startsWith(t)) || x.a.name.localeCompare(y.a.name, "fr", { sensitivity: "base" }))
    .map(({ a }) => a);
}

export async function searchArtists(term, country = "fr", limit = 10) {
  const q = encodeURIComponent(term);
  const [artists, songs] = await Promise.all([
    getJSON(`${ITUNES}/search?term=${q}&entity=musicArtist&country=${country}&limit=25`),
    getJSON(`${ITUNES}/search?term=${q}&entity=song&country=${country}&limit=50`).catch(() => ({ results: [] })),
  ]);
  const pop = new Map();
  (songs.results || []).forEach((s, i) => {
    const id = String(s.artistId);
    const p = pop.get(id) || { w: 0, name: s.artistName, genre: s.primaryGenreName || "" };
    p.w += 50 - i; // les titres en tête des résultats (les plus écoutés) comptent plus
    pop.set(id, p);
  });
  const cands = new Map();
  (artists.results || []).forEach((a, i) =>
    cands.set(String(a.artistId), { id: String(a.artistId), name: a.artistName, genre: a.primaryGenreName || "", rank: i }));
  // artistes trouvés seulement via leurs titres, sauf les duos créés pour un seul morceau (« A & B », « A, B »)
  for (const [id, p] of pop) {
    if (!cands.has(id) && p.w >= 60 && !/[&,]|feat| x /i.test(p.name)) cands.set(id, { id, name: p.name, genre: p.genre, rank: 30 });
  }
  const t = simplify(term), tw = words(term);
  const score = (c) => {
    const n = simplify(c.name), nw = words(c.name);
    let s = 0;
    if (n === t) s += 300;
    else if (n.startsWith(t)) s += 220;
    else if (tw.every((w) => nw.some((x) => x.startsWith(w)))) s += 180;
    else if (n.includes(t)) s += 60;
    else s -= 400;                              // ne correspond pas à ce qu'on a tapé
    s += 12 * Math.sqrt(pop.get(c.id)?.w || 0); // popularité
    s += 400 / (1 + 0.6 * c.rank);              // le classement d'Apple compte, surtout en tête
    return s;
  };
  const shown = new Set();
  return [...cands.values()]
    .filter((c) => !/[&,]/.test(c.name) || simplify(c.name) === t || c.rank < 3)
    .sort((a, b) => score(b) - score(a))
    // un homonyme inconnu (aucun titre populaire) ne s'affiche pas sous l'artiste connu du même nom
    .filter((c) => {
      const k = simplify(c.name);
      if (shown.has(k) && !pop.has(c.id)) return false;
      shown.add(k);
      return true;
    })
    .slice(0, limit)
    .map(({ id, name, genre }) => ({ id, name, genre }));
}


/**
 * Nom de l'artiste suivi si cette sortie est un featuring pour lui (il n'en est pas l'artiste principal),
 * sinon null. « SCH & SDM » n'est pas un feat pour SDM : il fait partie des artistes principaux.
 */
export function featOf(release, followedName) {
  if (!followedName || release.featured === false) return null;
  return simplify(release.artist).includes(simplify(followedName)) ? null : followedName;
}

function toRelease(c, followedId) {
  const name = c.collectionName || "";
  const kind = / - Single$/.test(name) ? "Single" : / - EP$/.test(name) ? "EP" : "Album";
  return {
    id: String(c.collectionId),
    title: name.replace(/ - (Single|EP)$/, ""),
    artist: c.artistName,
    artistId: followedId, // l'artiste suivi qui a amené cette sortie
    featured: c.artistId != null && followedId != null && String(c.artistId) !== String(followedId), // il n'en est pas l'artiste principal
    kind,
    date: c.releaseDate, // ISO, ex. 2026-11-14T08:00:00Z
    url: c.collectionViewUrl.replace(/\?uo=\d+$/, ""),
    tracks: c.trackCount || 0,
    artwork: (c.artworkUrl100 || "").replace(/\/\d+x\d+bb\./, "/600x600bb."),
  };
}

/**
 * Garde les sorties déjà parues depuis moins de `days` jours, les plus récentes d'abord.
 * `dedupe` : Apple publie parfois la même sortie sous deux fiches, on n'en garde qu'une.
 */
/**
 * Une sortie compte comme parue dès son jour de sortie (Apple met souvent une heure arbitraire, ex. 08:00 UTC) :
 * elle ne reste pas dans « À venir » le jour même.
 */
export function isReleased(r, now = Date.now()) {
  return String(r.date).slice(0, 10) <= new Date(now).toLocaleDateString("en-CA");
}

export function filterRecent(releases, { days = 30, now = Date.now(), dedupe = true } = {}) {
  const list = releases
    .filter((r) => isReleased(r, now) && now - Date.parse(r.date) <= days * 86400000)
    .sort((a, b) => b.date.localeCompare(a.date));
  return dedupe ? pickBest(list) : list;
}

/**
 * Même sortie sous plusieurs fiches Apple (ex. NITROUS en 10, 15 et 16 titres) : on garde la plus complète.
 * Les versions courtes sont souvent réservées à l'achat sur l'iTunes Store et ne s'écoutent pas dans Apple Music.
 * L'ordre (le plus récent d'abord) est conservé.
 */
export function pickBest(list) {
  const best = new Map();
  for (const r of list) {
    const key = `${r.artist}|${r.title}`.toLowerCase(), cur = best.get(key);
    if (!cur || (r.tracks || 0) > (cur.tracks || 0)) best.set(key, r);
  }
  const out = [], done = new Set();
  for (const r of list) {
    const key = `${r.artist}|${r.title}`.toLowerCase();
    if (!done.has(key)) { done.add(key); out.push(best.get(key)); }
  }
  return out;
}

/** Vérifie qu'un lien est bien une playlist Apple Music et renvoie l'adresse à lire. */
export function playlistUrl(input) {
  try {
    const u = new URL(String(input).trim().match(/https?:\/\/\S+/)?.[0] || "");
    if (u.protocol !== "https:" || !/^(embed\.)?music\.apple\.com$/.test(u.hostname)) return null;
    if (!/^\/[a-z]{2}\/playlist\//.test(u.pathname)) return null;
    return `https://music.apple.com${u.pathname}`;
  } catch {
    return null;
  }
}

/**
 * Artistes d'une page de playlist music.apple.com (données intégrées « serialized-server-data »).
 * Chaque titre liste ses artistes un par un (featurings compris), avec leur identifiant.
 */
export function parsePlaylistPage(html) {
  const m = html.match(/<script[^>]*id="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  const artists = new Map();
  const tracks = new Map();
  const walk = (node) => {
    if (Array.isArray(node)) { for (const x of node) walk(x); return; }
    if (!node || typeof node !== "object") return;
    const song = node.contentDescriptor?.kind === "song" && node.contentDescriptor.identifiers?.storeAdamID;
    if (song && node.title && !tracks.has(String(song))) {
      const art = node.artwork?.dictionary?.url;
      tracks.set(String(song), {
        id: String(song),
        title: node.title,
        artist: node.artistName || (node.subtitleLinks || []).map((l) => l.title).join(", "),
        url: node.contentDescriptor.url || null,
        artwork: art ? art.replace(/\{w\}x\{h\}(\{c\}|bb|cc)?\.\{f\}/, "200x200bb.jpg") : null,
      });
    }
    if (Array.isArray(node.subtitleLinks)) {
      for (const link of node.subtitleLinks) {
        const d = link?.segue?.destination?.contentDescriptor;
        const id = d?.kind === "artist" && d.identifiers?.storeAdamID;
        if (id && link.title && !artists.has(String(id))) artists.set(String(id), { id: String(id), name: link.title });
      }
    }
    for (const k in node) if (node[k] && typeof node[k] === "object") walk(node[k]);
  };
  walk(JSON.parse(m[1]));
  const title = (html.match(/<meta property="og:title" content="([^"]*)"/)?.[1] || "Playlist")
    .replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+sur\s+Apple\s+Music$/, "");
  return {
    title,
    image: coverFrom(html),
    artists: [...artists.values()],
    trackCount: tracks.size,
    // Apple ne met que les 300 premiers titres dans la page ; au-delà, elle indique une « page suivante »
    truncated: /PlaylistPaginationIntent/.test(html),
  };
}

/** Couverture carrée d'une page music.apple.com (à partir de son image de partage). */
function coverFrom(html) {
  const og = html.match(/<meta property="og:image" content="([^"]+)"/)?.[1];
  return og && /^https:\/\/is\d-ssl\.mzstatic\.com\//.test(og) ? og.replace(/\?.*$/, "").replace(/\/[^/]+$/, "/300x300bb.jpg") : null;
}

/**
 * Fiche d'un artiste depuis sa page music.apple.com : nom, photo (carrée) et biographie.
 * La photo vient de l'en-tête de la page (ou, à défaut, de l'image de partage og:image).
 */
export function parseArtistPage(html) {
  let header = null, similarItems = [];
  const m = html.match(/<script[^>]*id="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/);
  if (m) {
    try {
      const sections = JSON.parse(m[1])?.data?.[0]?.data?.sections || [];
      header = sections.find((s) => s.itemKind === "artistDetailHeader")?.items?.[0] || null;
      similarItems = sections.find((s) => /SimilarArtists/.test(s.id || ""))?.items || [];
    } catch {}
  }
  const template = header?.circleArtwork?.dictionary?.url || header?.artwork?.dictionary?.url;
  const og = html.match(/<meta property="og:image" content="([^"]+)"/)?.[1];
  const image = template
    ? template.replace("{w}x{h}{c}.{f}", "400x400cc.jpg")
    : og && /AMCArtistImages|\/Music\d*\//.test(og) ? og.replace(/\/[^/]+$/, "/400x400cc.jpg") : null;
  const name = header?.title || (html.match(/<meta property="og:title" content="([^"]*)"/)?.[1] || "").replace(/\s+sur\s+Apple\s+Music$/, "");
  // artistes similaires (section « Artistes similaires » de la page)
  const similar = [];
  for (const it of similarItems) {
    const id = it?.contentDescriptor?.kind === "artist" && it.contentDescriptor.identifiers?.storeAdamID;
    if (!id || !it.title) continue;
    const art = it.artwork?.dictionary?.url;
    similar.push({ id: String(id), name: it.title, image: art ? art.replace(/\{w\}x\{h\}(\{c\}|bb|cc)?\.\{f\}/, "200x200cc.jpg") : null });
  }
  return { name, image, bio: (header?.bio || "").trim(), similar: similar.slice(0, 12) };
}

/** Dates de sortie de titres (identifiants Apple Music), par paquets de 150 : { id: "2017-06-30T12:00:00Z" } */
export async function trackDates(ids, country = "fr") {
  const dates = {};
  for (const chunk of chunks([...new Set(ids)], 150)) {
    const json = await getJSON(`${ITUNES}/lookup?id=${chunk.join(",")}&country=${country}`);
    for (const r of json.results || []) if (r.trackId && r.releaseDate) dates[String(r.trackId)] = r.releaseDate;
  }
  return dates;
}

/** Discographie complète d'un artiste (ses propres sorties, sans ses apparitions), la plus récente d'abord. */
export async function discography(artistId, country = "fr") {
  return (await artistCatalog(artistId, country)).own;
}

/**
 * Catalogue d'un artiste : ses propres sorties (own) et ses apparitions chez les autres (feats, collaborations),
 * déjà parues, les plus récentes d'abord.
 */
export async function artistCatalog(artistId, country = "fr") {
  const id = String(artistId);
  const json = await getJSON(`${ITUNES}/lookup?id=${id}&entity=album&sort=recent&limit=200&country=${country}`);
  const all = (json.results || [])
    .filter((c) => c.wrapperType === "collection" && c.collectionViewUrl && c.releaseDate && Date.parse(c.releaseDate) <= Date.now())
    .map((c) => ({ ...toRelease(c, id), mine: String(c.artistId) === id }))
    .sort((a, b) => b.date.localeCompare(a.date));
  return { own: pickBest(all.filter((r) => r.mine)), appearances: pickBest(all.filter((r) => !r.mine)) };
}

/** Toutes les sorties connues des artistes donnés (récentes et à venir), une entrée par artiste suivi. */
async function lookupReleases(artistIds, country, limits = [15]) {
  const found = new Map();
  // toutes les requêtes partent en même temps (3 fois plus rapide qu'une par une avec 300 artistes)
  // sort=recent est indispensable (sinon Apple trie par popularité) mais approximatif :
  // on prend 15 sorties par artiste et on trie nous-mêmes.
  // Apple garde chaque réponse en cache séparément, et certaines copies sont en retard (une sortie du jour
  // présente avec limit=15 peut manquer avec limit=25) : avec plusieurs `limits`, les réponses sont fusionnées.
  const urls = [];
  for (const ids of chunks([...new Set(artistIds)], 40)) {
    for (const limit of limits) urls.push(`${ITUNES}/lookup?id=${ids.join(",")}&entity=album&sort=recent&limit=${limit}&country=${country}`);
  }
  const pages = await Promise.all(urls.map((u) => getJSON(u)));
  for (const json of pages) {
    let current = null;
    for (const r of json.results || []) {
      if (r.wrapperType === "artist") { current = String(r.artistId); continue; }
      if (r.wrapperType !== "collection" || !r.collectionViewUrl || !r.releaseDate) continue;
      const rel = toRelease(r, current);
      found.set(`${rel.id}|${current}`, rel);
    }
  }
  return [...found.values()];
}

/** Sorties pas encore parues (précommandes), dans les `days` prochains jours, la plus proche d'abord. */
export function filterUpcoming(releases, { days = 180, now = Date.now() } = {}) {
  const list = releases
    .filter((r) => !isReleased(r, now) && Date.parse(r.date) - now <= days * 86400000)
    .sort((a, b) => a.date.localeCompare(b.date));
  return pickBest(list);
}

/** Sorties récentes des artistes donnés (une entrée par artiste suivi et par sortie si dedupe=false). */
export async function recentReleases(artistIds, { country = "fr", days = 30, now = Date.now(), dedupe = true, limits } = {}) {
  return filterRecent(await lookupReleases(artistIds, country, limits), { days, now, dedupe });
}

/** Sorties récentes ET à venir, avec les mêmes requêtes : { recent, upcoming }. */
export async function catalogReleases(artistIds, { country = "fr", days = 30, now = Date.now() } = {}) {
  const all = await lookupReleases(artistIds, country);
  return { recent: filterRecent(all, { days, now }), upcoming: filterUpcoming(all, { days: 14, now }) }; // à venir : 14 prochains jours
}
