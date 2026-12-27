/**
 * Forum-sync — LA fin de la procédure manuelle du bot V2 (« npm run update »,
 * commit, push, restart PM2 à chaque perso).
 *
 * Compare les persos du wiki (API interne) aux posts déjà mappés en DB, PAR
 * ID, et crée les posts forum MANQUANTS : tags élément/classe/rareté, message
 * d'accueil avec le format attendu et le lien wiki. L'id du perso (et son slug,
 * pour l'affichage) est posé en DB à la création — jamais déduit du nom du
 * post. Un perso renommé garde donc son post, remis à son nouveau nom.
 *
 * Chaque passage commence par remplir les ids des lignes qui n'en ont pas
 * encore (base d'avant v3, cf. Store.backfillCharacterIds) : sans ça, juste
 * après la migration, aucun post ne serait connu par id et chaque perso en
 * recevrait un second.
 *
 * Tourne au boot, puis en cron (config.syncIntervalMs ; 10 min après un échec), et à la demande via
 * /sync. Réentrance : un seul sync à la fois (un second est ignoré), et jamais
 * pendant un resync (verrou partagé, cf. index-lock.ts : il attend la fin).
 */
import { ChannelType, DiscordAPIError, type Client, type ForumChannel } from 'discord.js';
import { config } from '../config.js';
import { logger } from '../lib/logger.js';
import type { Store } from '../db/store.js';
import { wiki, type WikiCharacter } from '../wiki/client.js';
import { joinUrl } from '../wiki/links.js';
import { startRetryLoop } from './boot.js';
import { withIndexLock } from './index-lock.js';

/** Délai entre deux créations de posts (rate limit Discord). */
const CREATE_DELAY_MS = 2000;

const ELEMENT_EMOJIS: Record<string, string> = {
  fire: '<:fire:1384065720073322547>',
  water: '<:water:1384065729422426122>',
  earth: '<:earth:1384065717980106752>',
  light: '<:light:1384065721914490920>',
  dark: '<:dark:1384065716126351462>',
};
const CLASS_EMOJIS: Record<string, string> = {
  striker: '<:striker:1384065877741273098>',
  healer: '<:healer:1384065868417339524>',
  mage: '<:mage:1384065869939740784>',
  defender: '<:defender:1384065865376596059>',
  ranger: '<:ranger:1384065872787669092>',
};

/** Message d'accueil d'un post ; sans `href` du site, la ligne de lien est omise. */
export function welcomeMessage(c: WikiCharacter, siteBaseUrl: string): string {
  const page = joinUrl(siteBaseUrl, c.href);
  const el = ELEMENT_EMOJIS[c.element] ?? c.element;
  const cl = CLASS_EMOJIS[c.class] ?? c.class;
  const stars = '⭐'.repeat(c.rarity || 1);
  return [
    `${stars} ${el} **${cap(c.element)}** • ${cl} **${cap(c.class)}**`,
    '',
    '📝 **How to review:**',
    '```',
    'X/5',
    'Your review here',
    '```',
    ...(page ? ['', `🔗 [View on Outerpedia](${page})`] : []),
  ].join('\n');
}

const cap = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** Posts dont le perso a changé de nom, titre et message d'accueil pas encore réécrits. */
const RENAMED_META = 'renamedPosts';
const renamedPosts = (store: Store): string[] =>
  JSON.parse(store.getMeta(RENAMED_META) ?? '[]') as string[];
const saveRenamedPosts = (store: Store, threadIds: string[]): void =>
  store.setMeta(RENAMED_META, JSON.stringify([...new Set(threadIds)]));

/** « Cet objet n'existe plus » : inutile de retenter. */
const isGone = (e: unknown): boolean => e instanceof DiscordAPIError && e.status === 404;

/**
 * Titre et message d'accueil au nom courant ; un post archivé le redevient ensuite.
 * false : le post n'est pas au bot, rien n'est réécrit.
 */
async function rewritePost(client: Client, threadId: string, c: WikiCharacter): Promise<boolean> {
  const thread = await client.channels.fetch(threadId);
  // Un post ouvert par un membre lui appartient : on n'y touche pas.
  if (!thread?.isThread() || thread.ownerId !== client.user?.id) return false;
  const { archived } = thread;
  await thread.edit({ name: c.name, archived: false }); // un fil archivé refuse les modifications
  try {
    const welcome = await thread.fetchStarterMessage().catch((e: unknown) => {
      if (isGone(e)) return null;
      throw e;
    });
    if (welcome?.author.id === client.user.id) {
      await welcome.edit(welcomeMessage(c, config.siteBaseUrl));
    }
  } finally {
    if (archived) await thread.setArchived(true);
  }
  return true;
}

/** Réécrit les posts des persos renommés ; un échec attend le passage suivant. */
async function updateRenamedPosts(
  client: Client,
  store: Store,
  characters: readonly WikiCharacter[],
): Promise<void> {
  for (const threadId of renamedPosts(store)) {
    const id = store.characterForThread(threadId)?.characterId;
    const character = characters.find((c) => c.id === id);
    try {
      if (character && (await rewritePost(client, threadId, character))) {
        logger.info('post d’un perso renommé réécrit', { threadId, slug: character.slug });
      }
    } catch (e) {
      if (!isGone(e)) {
        logger.warn(`post ${threadId} : nouveau nom pas encore écrit`, e);
        continue;
      }
    }
    saveRenamedPosts(
      store,
      renamedPosts(store).filter((t) => t !== threadId),
    );
  }
}

/**
 * Remplit les ids manquants d'après la liste du site, puis réécrit les slugs des
 * persos renommés ; les slugs qu'elle ne connaît pas sont journalisés (et
 * montrés par /status). Appelé sous le verrou
 * de l'index, par le forum-sync et le resync.
 */
export function fillCharacterIds(store: Store, characters: readonly WikiCharacter[]): void {
  const unresolved = store.backfillCharacterIds(characters);
  if (unresolved.length) {
    logger.warn(`index : ${unresolved.length} slug(s) sans id de perso`, { unresolved });
  }
  // Perso renommé : son ancien slug doit être libre avant qu'un autre le reprenne.
  try {
    const before = new Map(store.allThreads().map((t) => [t.threadId, t.slug]));
    const blocked = store.refreshSlugs(characters);
    const renamed = store.allThreads().filter((t) => before.get(t.threadId) !== t.slug);
    if (renamed.length) {
      saveRenamedPosts(store, [...renamedPosts(store), ...renamed.map((t) => t.threadId)]);
    }
    if (blocked.length) {
      logger.warn(`index : ${blocked.length} renommage(s) bloqué(s), slug déjà tenu`, { blocked });
    }
  } catch (e) {
    logger.warn('index : slugs renommés non réécrits', e);
  }
}

export interface SyncReport {
  created: string[];
  failed: string[];
  /** Discord a refusé au moins une création : à retenter bientôt. */
  retry?: boolean;
  total: number;
  /** Un autre passage était déjà en cours : celui-ci n'a rien fait. */
  busy?: boolean;
}

let syncing = false;

/** Crée les posts forum manquants ; renvoie le rapport (pour /sync et le log). */
export async function syncForumPosts(
  client: Client,
  store: Store,
  force = false,
): Promise<SyncReport> {
  if (syncing) return { created: [], failed: [], total: 0, busy: true };
  syncing = true;
  try {
    return await withIndexLock(() => createMissingPosts(client, store, force));
  } finally {
    syncing = false;
  }
}

async function createMissingPosts(
  client: Client,
  store: Store,
  force: boolean,
): Promise<SyncReport> {
  const characters = await wiki.getCharacters(force);
  fillCharacterIds(store, characters);
  await updateRenamedPosts(client, store, characters);
  const known = store.knownCharacterIds();
  const missing = characters.filter((c) => !known.has(c.id));
  const report: SyncReport = { created: [], failed: [], total: characters.length };
  if (missing.length === 0) {
    // Un passage SANS rien à créer est un sync réussi : il se date aussi
    // (sinon /status et /health affichent « jamais synchronisé » à vie).
    store.setMeta('lastForumSync', new Date().toISOString());
    return report;
  }

  const forum = (await client.channels.fetch(config.reviews.forumChannelId)) as ForumChannel;
  if (forum?.type !== ChannelType.GuildForum) {
    throw new Error(`forum-sync : ${config.reviews.forumChannelId} n'est pas un forum`);
  }

  // Tags du forum par nom normalisé (élément/classe/rareté déjà créés).
  const tagIds = new Map<string, string>();
  for (const tag of forum.availableTags) tagIds.set(tag.name.toLowerCase(), tag.id);

  for (const c of missing) {
    // Vérifié AVANT de créer : `threads.slug` est unique, un post créé puis
    // refusé par la base serait recréé, en double, à chaque passage.
    if (store.threadSlugTaken(c.slug)) {
      report.failed.push(c.slug);
      logger.error('post non créé : slug déjà porté par un autre post', { slug: c.slug, id: c.id });
      continue;
    }

    const appliedTags = [
      tagIds.get(c.element.toLowerCase()),
      tagIds.get(c.class.toLowerCase()),
      tagIds.get('★'.repeat(c.rarity)),
    ].filter((t): t is string => Boolean(t));

    try {
      const thread = await forum.threads
        .create({
          name: c.name,
          autoArchiveDuration: 10080, // 1 semaine — l'archivage n'enlève rien au mapping
          rateLimitPerUser: 60, // slow mode : 1 message / 60 s
          message: { content: welcomeMessage(c, config.siteBaseUrl) },
          appliedTags,
        })
        .catch((e: unknown) => {
          // Seul ce refus se retente vite : un post créé puis refusé par la base
          // serait recréé à chaque passage si sa suppression échoue aussi.
          report.retry = true;
          throw e;
        });
      try {
        store.registerThread(thread.id, c.id, c.slug);
      } catch (e) {
        // Un post que l'index ignore serait recréé au passage suivant.
        await thread.delete().catch((err: unknown) => {
          logger.error('post non enregistré ET non supprimé, à retirer à la main', err);
        });
        throw e;
      }
      report.created.push(c.slug);
      logger.info('post forum créé', { slug: c.slug, threadId: thread.id });
    } catch (e) {
      report.failed.push(c.slug);
      logger.error(`création du post ${c.slug} échouée`, e);
    }
    await new Promise((r) => setTimeout(r, CREATE_DELAY_MS));
  }

  if (!report.retry) store.setMeta('lastForumSync', new Date().toISOString());
  return report;
}

/** Essais rapprochés après une création refusée ; au-delà, un refus durable attend le rythme normal. */
const MAX_QUICK_RETRIES = 3;

/**
 * Boucle du sync : un premier passage, puis périodique ; un passage raté se retente
 * dans 10 min, trois fois au plus de suite quand c'est Discord qui refuse un post.
 */
export function startForumSyncLoop(client: Client, store: Store): void {
  let refusals = 0; // passages de suite avec une création refusée
  startRetryLoop({
    run: async () => {
      const { retry, failed } = await syncForumPosts(client, store, true);
      refusals = retry ? refusals + 1 : 0;
      if (!retry) return;
      const message = `posts non créés : ${failed.join(', ')}`;
      if (refusals <= MAX_QUICK_RETRIES) throw new Error(message);
      logger.error(`forum-sync : ${message} — prochain essai au passage normal`);
    },
    onError: (e) => logger.error('forum-sync échoué — nouvel essai dans 10 min', e),
    everyMs: config.syncIntervalMs,
    retryMs: 10 * 60_000,
  });
}
