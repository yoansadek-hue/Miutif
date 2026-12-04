// Robot (GitHub Actions) : récupère chez Apple les sorties récentes de tous les artistes suivis
// et les écrit dans un fichier JSON que le serveur Miutif lit pour les notifs de 11 h.
// Lancer : node scripts/fetch-releases.mjs [fichier de sortie]
import { writeFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { recentReleases, filterRecent } from "../public/music.js";

const API = process.env.MIUTIF_URL || "https://miutif.miutif.workers.dev";
const out = process.argv[2] || "out/releases.json";

async function withRetry(fn, tries = 4) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) {
      if (i >= tries) throw e;
      console.warn(`Essai ${i} raté (${e.message}), nouvel essai…`);
      await new Promise((r) => setTimeout(r, 5000 * i));
    }
  }
}

const res = await withRetry(async () => {
  const r = await fetch(`${API}/api/artists`);
  if (!r.ok) throw new Error(`Miutif ne répond pas (${r.status})`);
  return r.json();
});

// Sorties publiées au passage précédent (fichier de la branche data, récupéré par le workflow).
// Apple « perd » parfois une sortie d'un passage à l'autre : ce qui a été vu une fois est gardé (14 jours).
const prevPath = process.argv[3];
let prev = {};
if (prevPath) {
  try { prev = JSON.parse(await readFile(prevPath, "utf8")).byCountry || {}; } catch { prev = {}; }
}

const byCountry = {};
let total = 0;
for (const [country, ids] of Object.entries(res.countries || {})) {
  const fresh = await withRetry(() => recentReleases(ids, { country, days: 14, dedupe: false, limits: [15, 25] }));
  const followed = new Set(ids);
  const merged = new Map((prev[country] || []).filter((x) => followed.has(x.artistId)).map((x) => [`${x.id}|${x.artistId}`, x]));
  for (const x of fresh) merged.set(`${x.id}|${x.artistId}`, x);
  byCountry[country] = filterRecent([...merged.values()], { days: 14, dedupe: false });
  total += byCountry[country].length;
  console.log(`${country} : ${ids.length} artistes → ${fresh.length} sorties trouvées, ${byCountry[country].length} en tout avec le passage précédent`);
}

await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, JSON.stringify({ updated: new Date().toISOString(), byCountry }));
console.log(`${total} sorties écrites dans ${out}`);
