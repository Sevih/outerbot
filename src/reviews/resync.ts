/**
 * Resync — reconstruction COMPLÈTE de l'index depuis Discord, qui reste la
 * seule source de vérité. Sert à la migration initiale (threads créés par le
 * bot V2) et à la réparation (DB perdue, doute sur l'état).
 *
 * Deux différences assumées avec le rebuild du bot V2 :
 *   - TOUS les messages sont lus (pagination par `before`), pas les 100
 *     derniers — aucun thread actif n'a vocation à perdre ses vieilles reviews ;
 *   - le mapping thread → perso (id) passe par la DB quand il existe, et ne
 *     DÉRIVE du nom du thread qu'en dernier recours (threads hérités de la V2),
 *     résolu contre les NOMS de l'API wiki — un thread irrésoluble est signalé,
 *     jamais deviné. Le slug écrit est celui que le site donne aujourd'hui à
 *     cet id (renommage compris), sinon celui de la DB.
 *
 * Écriture ATOMIQUE en fin de scan (`store.replaceAll`) : un resync interrompu
 * ne laisse jamais une base à moitié vide. Le forum-sync attend la fin du
 * resync (verrou partagé, cf. index-lock.ts) : un post qu'il créerait pendant
 * le scan serait effacé par cette réécriture. Le listener, lui, continue : les
 * fils où il s'est passé quelque chose pendant le scan sont relus avant
 * l'écriture (cf. thread-activity.ts).
 *
 * Deux usages : `/admin resync`, qui réapplique les règles de dépôt à tout, et
 * le rattrapage automatique (`catchUp`, au démarrage puis chaque jour), qui ne
 * les applique qu'aux messages nouveaux pour l'index : une review déjà admise ne
 * disparaît pas du site parce que son auteur a quitté le serveur.
 *
 * Même index que le direct : un membre garde sa PLUS ANCIENNE review au format
 * (le direct garde la première et efface les suivantes), et le score ne compte
 * pas la réaction du bot, seulement si elle est là.
 */
import {
  ChannelType,
  DiscordAPIError,
  RESTJSONErrorCodes,
  type AnyThreadChannel,
  type Client,
  type ForumChannel,
  type Message,
} from 'discord.js';
import { config } from '../config.js';
import { logger } from '../lib/logger.js';
import type { NewReview, Store } from '../db/store.js';
import { wiki } from '../wiki/client.js';
import { fillCharacterIds } from './forum-sync.js';
import { parseReview, reviewGate, sanitizeReviewText, scoreFromReactions } from './core.js';
import { withIndexLock } from './index-lock.js';
import { withThreadActivity } from './thread-activity.js';

/** Relectures des fils touchés pendant le scan, avant de s'en remettre à l'index. */
const MAX_REREADS = 5;

export interface ResyncReport {
  threads: number;
  reviews: number;
  /** Messages au bon format écartés par `reviewGate` (âge de compte, rôle). */
  refused: number;
  /** Threads du forum qu'on n'a pas su relier à un perso (à /link à la main). */
  unresolved: string[];
  /** Posts que Discord n'a pas rendus en entier : leurs reviews déjà indexées sont gardées. */
  incomplete: string[];
}

/** Tous les threads du forum, actifs ET archivés (paginés). */
async function fetchAllThreads(forum: ForumChannel): Promise<AnyThreadChannel[]> {
  const out = new Map<string, AnyThreadChannel>();

  const active = await forum.threads.fetch();
  for (const t of active.threads.values()) out.set(t.id, t);

  let before: number | undefined;
  for (;;) {
    const page = await forum.threads.fetchArchived({ limit: 100, ...(before ? { before } : {}) });
    if (page.threads.size === 0) break;
    for (const t of page.threads.values()) {
      out.set(t.id, t);
      before = t.archiveTimestamp ?? before;
    }
    if (!page.hasMore) break;
  }
  return [...out.values()];
}

const isUnknownChannel = (e: unknown): boolean =>
  e instanceof DiscordAPIError && e.code === RESTJSONErrorCodes.UnknownChannel;

/**
 * Posts de l'index que la liste du forum n'a pas rendus. Un fil désarchivé entre
 * la lecture des actifs et celle des archivés n'est dans aucune des deux : on le
 * demande par son id, et seul « salon inconnu » vaut suppression.
 */
async function fetchUnlisted(
  client: Client,
  forum: ForumChannel,
  threadIds: string[],
): Promise<AnyThreadChannel[]> {
  const out: AnyThreadChannel[] = [];
  for (const id of threadIds) {
    try {
      const channel = await client.channels.fetch(id, { force: true });
      if (channel?.isThread() && channel.parentId === forum.id) out.push(channel);
    } catch (e) {
      if (!isUnknownChannel(e)) throw e;
    }
  }
  return out;
}

/** Tous les messages d'un thread (pagination par `before` — pas de limite 100). */
async function* allMessages(thread: AnyThreadChannel) {
  let before: string | undefined;
  for (;;) {
    const page = await thread.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (page.size === 0) return;
    for (const m of page.values()) yield m;
    before = page.last()!.id;
    if (page.size < 100) return;
  }
}

/**
 * Rôles de l'auteur d'un message relu, mis en cache par utilisateur. Un message
 * lu par l'API REST ne porte pas son membre : on le demande au serveur. `null`
 * = plus membre du serveur ; toute autre erreur remonte (scan du thread
 * incomplet, signalé), plutôt que d'écarter une review à tort.
 */
function memberRolesResolver(forum: ForumChannel) {
  const byUser = new Map<string, string[] | null>();
  return async (message: Message): Promise<string[] | null> => {
    const userId = message.author.id;
    if (!byUser.has(userId)) {
      const member =
        message.member ??
        (await forum.guild.members.fetch(userId).catch((e: unknown) => {
          if (e instanceof DiscordAPIError && e.code === RESTJSONErrorCodes.UnknownMember)
            return null;
          throw e;
        }));
      byUser.set(userId, member ? [...member.roles.cache.keys()] : null);
    }
    return byUser.get(userId)!;
  };
}

type ScanState = 'complete' | 'incomplete' | 'gone';

/**
 * La plus ancienne review au format de chaque membre dans un fil. Discord rend
 * les messages du plus récent au plus ancien : on compare les dates. Une review
 * d'`admitted` (déjà dans l'index) garde sa place quoi qu'il arrive. Un scan
 * interrompu rend ce qu'il a déjà lu, `incomplete` ; un fil supprimé, `gone`.
 */
async function firstReviewByUser(
  thread: AnyThreadChannel,
  admitted: ReadonlySet<string>,
): Promise<{
  first: Map<string, { message: Message; rating: number; text: string }>;
  state: ScanState;
}> {
  const first = new Map<string, { message: Message; rating: number; text: string }>();
  let read = 0;
  try {
    for await (const message of allMessages(thread)) {
      read++;
      if (message.author.bot) continue;
      const parsed = parseReview(message.content);
      if (!parsed) continue;
      const text = sanitizeReviewText(parsed.text, config.reviews.maxTextLength);
      if (!text) continue;
      const seen = first.get(message.author.id);
      const kept = seen && admitted.has(seen.message.id);
      if (
        !seen ||
        (!kept && message.createdTimestamp < seen.message.createdTimestamp) ||
        admitted.has(message.id)
      ) {
        first.set(message.author.id, { message, rating: parsed.rating, text });
      }
    }
  } catch (e) {
    if (isUnknownChannel(e)) return { first, state: 'gone' };
    logger.warn(`resync : scan du thread « ${thread.name} » incomplet`, e);
    return { first, state: 'incomplete' };
  }
  // Un post garde au moins son message d'accueil. Aucun message : le plus souvent
  // le bot n'a plus le droit de lire l'historique (Discord répond alors une liste
  // vide, sans erreur). On ne vide pas l'index là-dessus.
  return { first, state: read > 0 ? 'complete' : 'incomplete' };
}

/** Un post à indexer, et ce que sa dernière lecture a donné. */
interface Post {
  thread: AnyThreadChannel;
  characterId: string | null;
  slug: string;
  state: ScanState;
  found: NewReview[];
  /** Les messages de `found`, par id. */
  messages: Map<string, Message>;
  /** Messages au format écartés par `reviewGate`. */
  refused: number;
}

/**
 * Pose sur les reviews rattrapées les réactions du dépôt en direct (✅ et amorce
 * des votes). Un fil archivé les refuse, et un échec ne change rien à l'index.
 */
async function confirmCaughtUp(posts: Post[], caughtUp: NewReview[]): Promise<void> {
  const byThread = new Map(posts.map((p) => [p.thread.id, p]));
  for (const { threadId, messageId } of caughtUp) {
    const post = byThread.get(threadId);
    const message = post?.messages.get(messageId);
    if (!message || post?.thread.archived) continue;
    for (const emoji of ['✅', '👍', '👎']) {
      if (!message.reactions.cache.get(emoji)?.me) await message.react(emoji).catch(() => {});
    }
  }
  if (caughtUp.length) {
    logger.info('reviews rattrapées', { messageIds: caughtUp.map((r) => r.messageId) });
  }
}

export function resyncFromDiscord(
  client: Client,
  store: Store,
  options: { catchUp?: boolean } = {},
): Promise<ResyncReport> {
  return withIndexLock(() =>
    withThreadActivity((touched) => rebuildIndex(client, store, touched, options.catchUp ?? false)),
  );
}

async function rebuildIndex(
  client: Client,
  store: Store,
  touched: Set<string>,
  catchUp: boolean,
): Promise<ResyncReport> {
  const forum = (await client.channels.fetch(config.reviews.forumChannelId)) as ForumChannel;
  if (forum?.type !== ChannelType.GuildForum) {
    throw new Error(`resync : ${config.reviews.forumChannelId} n'est pas un forum`);
  }

  // Résolutions de perso : DB d'abord (ids remplis avant lecture), sinon nom du
  // thread ↔ nom wiki (héritage V2).
  const characters = await wiki.getCharacters(true);
  fillCharacterIds(store, characters);
  const idByName = new Map(characters.map((c) => [c.name.toLowerCase(), c.id]));
  const slugById = new Map(characters.map((c) => [c.id, c.slug]));
  const knownByThread = new Map(store.allThreads().map((t) => [t.threadId, t]));

  const posts: Post[] = [];
  const unresolved: string[] = [];
  const memberRoles = memberRolesResolver(forum);
  // Sans rôle requis, inutile d'interroger le serveur pour chaque auteur.
  const needRoles = config.reviews.allowedRoleIds.length > 0;
  const now = Date.now();

  // Un seul post par perso, et par slug (index uniques) : les posts connus de la
  // base passent d'abord, puis les plus anciens. Un second post au nom d'un perso
  // déjà pris est signalé ; l'écrire ferait échouer tout le resync.
  const listed = await fetchAllThreads(forum);
  const listedIds = new Set(listed.map((t) => t.id));
  const unlisted = [...knownByThread.keys()].filter((id) => !listedIds.has(id));
  const scanned = [...listed, ...(await fetchUnlisted(client, forum, unlisted))].sort(
    (a, b) =>
      Number(knownByThread.has(b.id)) - Number(knownByThread.has(a.id)) ||
      a.id.length - b.id.length ||
      (a.id < b.id ? -1 : 1),
  );
  const takenIds = new Set<string>();
  const takenSlugs = new Set<string>();

  /** Lit un fil et range le résultat dans son post. */
  const scan = async (post: Post): Promise<void> => {
    const { thread, characterId, slug } = post;
    // Oublié AVANT la lecture : ce qui arrive pendant la fera refaire.
    touched.delete(thread.id);
    const admitted = new Set(
      catchUp ? store.reviewsInThread(thread.id).map((r) => r.messageId) : [],
    );
    const { first, state } = await firstReviewByUser(thread, admitted);
    Object.assign(post, { state, found: [], messages: new Map(), refused: 0 });
    if (state === 'gone') return;
    try {
      for (const { message, rating, text } of first.values()) {
        // Même garde-fou que le dépôt en direct (listener).
        const allowed =
          admitted.has(message.id) ||
          reviewGate(
            message.author.createdTimestamp,
            needRoles ? await memberRoles(message) : null,
            now,
            config.reviews,
          ).allowed;
        if (!allowed) {
          post.refused++;
          continue;
        }
        post.messages.set(message.id, message);
        post.found.push({
          messageId: message.id,
          threadId: thread.id,
          characterId,
          slug,
          userId: message.author.id,
          username: message.author.username,
          displayName: message.member?.displayName ?? message.author.displayName,
          avatar: message.author.avatar,
          rating,
          text,
          score: scoreFromReactions(
            message.reactions.cache.get('👍'),
            message.reactions.cache.get('👎'),
          ),
          createdAt: message.createdAt.toISOString(),
        });
      }
    } catch (e) {
      post.state = 'incomplete';
      logger.warn(`resync : auteurs du thread « ${thread.name} » non vérifiés`, e);
    }
  };

  for (const thread of scanned) {
    const known = knownByThread.get(thread.id);
    // Un post connu de la DB garde ce qu'elle dit, même sans id : son nom ne
    // décide pas (un ancien post « Snow » d'un slug périmé prendrait l'id du
    // post courant de Snow, et l'index unique ferait échouer tout le resync).
    const characterId = known
      ? known.characterId
      : (idByName.get(thread.name.toLowerCase()) ?? null);
    // Un post connu dont le slug reste sans id (/status le montre) est gardé tel quel.
    const slug = (characterId && slugById.get(characterId)) || known?.slug;
    if (!slug) {
      unresolved.push(thread.name);
      continue;
    }
    if ((characterId !== null && takenIds.has(characterId)) || takenSlugs.has(slug)) {
      unresolved.push(`${thread.name} (doublon)`);
      logger.warn('resync : second post pour un même perso, laissé hors de l’index', {
        threadId: thread.id,
        slug,
      });
      continue;
    }
    if (characterId !== null) takenIds.add(characterId);
    takenSlugs.add(slug);

    const post: Post = {
      thread,
      characterId,
      slug,
      state: 'incomplete',
      found: [],
      messages: new Map(),
      refused: 0,
    };
    posts.push(post);
    await scan(post);
  }

  // Ce que le listener a vu passer depuis la lecture d'un fil : on le relit.
  for (let i = 0; i < MAX_REREADS; i++) {
    const stale = posts.filter((p) => touched.has(p.thread.id));
    if (stale.length === 0) break;
    for (const post of stale) await scan(post);
  }

  // Plus aucune attente d'ici à l'écriture : rien ne peut s'intercaler.
  const threads: { threadId: string; characterId: string | null; slug: string }[] = [];
  const reviews: NewReview[] = [];
  const incomplete: string[] = [];
  let refused = 0;
  for (const { thread, characterId, slug, state, found, refused: gated } of posts) {
    const known = Boolean(store.threadOf(thread.id));
    if (state === 'gone' || (knownByThread.has(thread.id) && !known)) continue; // supprimé
    threads.push({ threadId: thread.id, characterId, slug });
    refused += gated;
    if (known && touched.has(thread.id)) {
      // Encore touché après les relectures : la lecture est périmée, l'index suit
      // le direct. Le prochain resync fera le reste.
      reviews.push(...store.reviewsInThread(thread.id).map((r) => ({ ...r, characterId, slug })));
      continue;
    }
    if (state === 'complete') {
      reviews.push(...found);
      continue;
    }

    // Fil pas rendu en entier : ce que l'index sait passe d'abord (une review
    // non lue n'est pas une review supprimée), complété par ce qui a été lu.
    incomplete.push(thread.name);
    const byUser = new Map<string, NewReview>();
    for (const r of [...store.reviewsInThread(thread.id), ...found]) {
      if (!byUser.has(r.userId)) byUser.set(r.userId, { ...r, characterId, slug });
    }
    reviews.push(...byUser.values());
  }

  const caughtUp = catchUp ? reviews.filter((r) => !store.hasMessage(r.messageId)) : [];
  store.replaceAll(threads, reviews);
  store.setMeta('lastResync', new Date().toISOString());

  const report = {
    threads: threads.length,
    reviews: reviews.length,
    refused,
    unresolved,
    incomplete,
  };
  logger.info(catchUp ? 'rattrapage terminé' : 'resync terminé', report);
  await confirmCaughtUp(posts, caughtUp);
  return report;
}
