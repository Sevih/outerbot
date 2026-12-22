/**
 * Client de l'API interne du site — LA source des données wiki du bot.
 *
 * Le bot V2 embarquait une COPIE des données (GitHub raw → fichiers committés
 * dans son repo, resync manuel à chaque perso). Ici : zéro copie, zéro commit —
 * on interroge le site (réseau Docker en prod, localhost en dev) qui sert des
 * routes dédiées `/api/bot/*` (ISR côté site). Contrat volontairement MINCE :
 * uniquement ce que les embeds Discord affichent.
 *
 * Cache mémoire TTL : une commande n'attend jamais un refresh. Donnée périmée,
 * elle est servie tout de suite et se rafraîchit en arrière-plan ; si le site est
 * injoignable, on GARDE la version précédente (stale) : le bot dégrade, il ne
 * casse pas. Discord ne laisse que 3 s pour répondre : sans rien en cache, on
 * renonce avant, et la lecture finit seule pour la commande suivante.
 */
import { config } from '../config.js';
import { logger } from '../lib/logger.js';

/** Un perso tel que le bot en a besoin (création de post forum + /char). */
export interface WikiCharacter {
  slug: string;
  name: string;
  element: string;
  class: string;
  rarity: number;
  /** Id V3 du perso. */
  id: string;
  /** Fiche du perso, chemin du site sans préfixe de langue — fourni par le site. */
  href?: string;
  /** Face icon, chemin d'image relatif (préfixé par IMG_BASE_URL) — fourni par le site. */
  icon?: string;
}

/** Un guide (catégorie + slug + titre EN) pour /guide. */
export interface WikiGuide {
  category: string;
  slug: string;
  title: string;
  /** Page du guide, chemin du site sans préfixe de langue — fourni par le site. */
  href?: string;
}

/** Un équipement pour /item — champs des embeds V2, rien de plus. */
export interface WikiItem {
  /** `reactor` et `module` : pièces Chaos (Réacteur, Module de classe). */
  type: 'weapon' | 'amulet' | 'set' | 'talisman' | 'ee' | 'reactor' | 'module';
  slug: string;
  name: string;
  icon: string;
  classLimit?: string;
  /** Nom + paliers du passif, pré-formatés côté site. */
  effectName?: string;
  effectTiers?: string[];
  /** Source d'obtention en clair (boss, boutique…). */
  source?: string;
  /** EE : le porteur. */
  characterName?: string;
  /** Page détail, chemin du site sans préfixe de langue — fourni par le site. */
  href?: string;
}

/** Un code promo ACTIF (annonces). Récompenses déjà en texte EN. */
export interface WikiCoupon {
  code: string;
  start: string;
  end: string;
  rewards: { name: string; qty: string }[];
  /** Page des codes, chemin du site sans préfixe de langue — fourni par le site. */
  href?: string;
  /** Page officielle d'échange, adresse absolue — fournie par le site (le bot n'en garde aucune). */
  redeemUrl?: string;
}

/** Une entrée PUBLIÉE du journal du site (annonces). */
export interface WikiChangelogEntry {
  /** Identité stable de l'entrée, fournie par le site : ni le titre ni la date ne la changent. */
  id?: string;
  date: string;
  type: 'guide' | 'update' | 'feature' | 'character' | 'news' | 'fix';
  title: string;
  /** Puces EN, markdown `**gras**` compris par Discord. */
  content: string[];
  /** Chemin du site, sans préfixe de langue. */
  href: string;
  /** Chemin d'image relatif (préfixé par IMG_BASE_URL). */
  thumb?: string;
}

/**
 * Champs que le site sert pour que le bot ne recopie aucune de ses conventions
 * (liens, vignette, URL d'échange, id du journal). Absents (site pas encore à
 * jour) : le lien est omis, l'entrée du journal garde l'ancienne clé — et on
 * le dit UNE fois par route et par champ, pas à chaque passage.
 */
const SITE_FIELDS: Record<string, readonly string[]> = {
  '/api/bot/characters': ['href', 'icon'],
  '/api/bot/guides': ['href'],
  '/api/bot/items': ['href'],
  '/api/bot/coupons': ['href', 'redeemUrl'],
  '/api/bot/changelog': ['id'],
};

const warnedMissing = new Set<string>();

function warnMissingFields(path: string, data: unknown): void {
  if (!Array.isArray(data)) return;
  for (const field of SITE_FIELDS[path] ?? []) {
    const key = `${path}.${field}`;
    if (warnedMissing.has(key)) continue;
    const missing = data.filter((d) => !(d as Record<string, unknown>)?.[field]).length;
    if (missing === 0) continue;
    warnedMissing.add(key);
    logger.warn(`wiki : ${key} absent sur ${missing}/${data.length} entrées (site pas à jour ?)`);
  }
}

interface CacheEntry<T> {
  data: T;
  fetchedAt: number;
}

const TTL_MS = 60 * 60 * 1000; // 1 h — le cron de sync force un refresh de toute façon.

/** Attente maximale d'une commande quand le cache est vide. */
const FIRST_LOAD_MS = 2_000;

export class WikiClient {
  private characters?: CacheEntry<WikiCharacter[]>;
  private guides?: CacheEntry<WikiGuide[]>;
  private items?: CacheEntry<WikiItem[]>;
  /** Lectures en cours, par route : un seul appel à la fois. */
  private readonly loading = new Map<string, Promise<unknown>>();

  private async fetchJson<T>(path: string): Promise<T> {
    const res = await fetch(`${config.wikiApiUrl}${path}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`);
    const data: unknown = await res.json();
    warnMissingFields(path, data);
    return data as T;
  }

  /** Lit la route et range le résultat ; rejoint la lecture déjà en cours. */
  private load<T>(path: string, put: (e: CacheEntry<T>) => void): Promise<T> {
    const current = this.loading.get(path) as Promise<T> | undefined;
    if (current) return current;
    const run = this.fetchJson<T>(path)
      .then((data) => {
        put({ data, fetchedAt: Date.now() });
        return data;
      })
      .finally(() => this.loading.delete(path));
    this.loading.set(path, run);
    return run;
  }

  /**
   * Lecture avec cache TTL. Périmé : l'ancienne donnée part tout de suite, le
   * refresh suit en arrière-plan. `force` (forum-sync, resync) attend le site ;
   * une erreur y est journalisée et sert l'ancienne donnée. Elle ne remonte que
   * s'il n'y a jamais rien eu.
   */
  private async cached<T>(
    entry: CacheEntry<T> | undefined,
    path: string,
    put: (e: CacheEntry<T>) => void,
    force = false,
  ): Promise<T> {
    if (entry && !force && Date.now() - entry.fetchedAt < TTL_MS) return entry.data;
    const load = this.load(path, put);
    if (entry) {
      const settled = load.catch((e: unknown) => {
        logger.warn(`wiki: refresh ${path} échoué, données stale servies`, e);
        return entry.data;
      });
      return force ? settled : entry.data;
    }
    if (force) return load;

    let timer: NodeJS.Timeout | undefined;
    const tooSlow = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${path} : pas encore de réponse`)), FIRST_LOAD_MS);
    });
    return Promise.race([load, tooSlow]).finally(() => clearTimeout(timer));
  }

  getCharacters(force = false): Promise<WikiCharacter[]> {
    return this.cached(this.characters, '/api/bot/characters', (e) => (this.characters = e), force);
  }

  /**
   * Liste en cache telle quelle, même périmée, SANS fetch (undefined si rien
   * encore) : pour l'API HTTP, que le site interroge avec un délai de 2 s.
   */
  peekCharacters(): WikiCharacter[] | undefined {
    return this.characters?.data;
  }

  getGuides(force = false): Promise<WikiGuide[]> {
    return this.cached(this.guides, '/api/bot/guides', (e) => (this.guides = e), force);
  }

  getItems(force = false): Promise<WikiItem[]> {
    return this.cached(this.items, '/api/bot/items', (e) => (this.items = e), force);
  }

  /**
   * Annonces : SANS cache ni repli stale — la boucle d'annonce a sa propre
   * cadence, et une donnée périmée n'a rien à annoncer.
   */
  fetchCoupons(): Promise<WikiCoupon[]> {
    return this.fetchJson('/api/bot/coupons');
  }

  fetchChangelog(): Promise<WikiChangelogEntry[]> {
    return this.fetchJson('/api/bot/changelog');
  }

  /** État pour /status et /health. */
  status(): { charactersCount: number; lastFetch: string | null } {
    return {
      charactersCount: this.characters?.data.length ?? 0,
      lastFetch: this.characters ? new Date(this.characters.fetchedAt).toISOString() : null,
    };
  }
}

/** Singleton du process. */
export const wiki = new WikiClient();
