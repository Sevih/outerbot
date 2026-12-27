/**
 * Listener du forum reviews — traduit les events Discord en mutations du store.
 *
 * Cycle de vie d'une review :
 *   message dans un thread du forum  → parse X/5 → store + réactions ✅👍👎 ;
 *   message édité                    → nouvelle note/texte, ou retirée si
 *                                      elle n'est plus au format (l'auteur
 *                                      en est prévenu sous son message) ;
 *   réaction 👍/👎 (hors bot)        → ±1 sur le score ;
 *   réactions vidées (modération)    → score recalculé depuis Discord ;
 *   message supprimé, ou purgé       → review supprimée ;
 *   post supprimé                    → le post et ses reviews sortent de
 *                                      l'index (le forum-sync le recréera).
 * Les suppressions se lisent sur l'événement brut, par id : discord.js ne dit
 * rien d'un fil absent de son cache (archivé avant le démarrage, ou depuis plus
 * de quatre heures). Pour la même raison, tout autre événement d'un tel fil fait
 * relire son message sur Discord.
 *
 * Un message invalide est expliqué puis effacé (le thread reste propre), sauf si
 * son auteur le corrige avant ; un thread inconnu du mapping est ignoré en silence.
 */
import type {
  Client,
  Message,
  MessageReaction,
  PartialMessage,
  PartialMessageReaction,
  PartialUser,
  User,
} from 'discord.js';
import { Events, Partials } from 'discord.js';
import { config } from '../config.js';
import { logger } from '../lib/logger.js';
import type { Store } from '../db/store.js';
import { parseReview, reviewGate, sanitizeReviewText, type ReviewRejection } from './core.js';
import { applyEdit, rescoreFromReactions } from './index-events.js';
import { noteThreadActivity } from './thread-activity.js';

/**
 * Objets incomplets que le client doit accepter : les réactions arrivent sur des
 * messages non cachés, et le retrait d'un vote ne dit de son auteur que l'id.
 * Sans eux, discord.js n'émet pas ces événements.
 */
export const REVIEW_PARTIALS = [
  Partials.Message,
  Partials.Reaction,
  Partials.Channel,
  Partials.User,
];

const REJECTION_MESSAGES: Record<ReviewRejection, string | null> = {
  duplicate: '⚠️ You already have a review for this character. Delete your previous one first.',
  bad_format:
    '❌ Invalid format. Edit your message, or post a new one, like this:\n' +
    '```\nX/5\nYour review text here (at least 3 characters)\n```',
  empty_after_sanitize: '❌ Your review text is empty after sanitization.',
  unknown_thread: null, // pas un thread de review — silence
};

/** Temps laissé à l'auteur pour lire la réponse du bot (et copier son texte, s'il est refusé). */
const REJECTED_TTL_MS = 60_000;

/**
 * Un effacement prévu, rangé par le message qui l'a causé : un message refusé et la
 * réponse du bot, ou la seule réponse. Sans réponse ni minuteur tant qu'elle part.
 */
interface Rejected {
  reply?: Message;
  timer?: NodeJS.Timeout;
  /** Efface tout de suite ce que le minuteur devait effacer. */
  erase?: () => Promise<unknown>;
}

/** Prévoit l'effacement ; `messages` partent ensemble, une erreur n'arrête pas l'autre. */
function eraseLater(
  rejected: Map<string, Rejected>,
  id: string,
  entry: Rejected,
  messages: Message[],
): void {
  entry.erase = () => Promise.allSettled(messages.map((m) => m.delete()));
  entry.timer = setTimeout(() => {
    rejected.delete(id);
    void entry.erase?.();
  }, REJECTED_TTL_MS);
}

/**
 * Répond, laisse lire, puis efface la question ET la réponse ensemble : effacé
 * tout de suite, un long avis refusé pour sa mise en forme serait perdu. Sorti
 * de `rejected` entre-temps (corrigé sur place), le message reste.
 */
async function explainAndDelete(
  rejected: Map<string, Rejected>,
  message: Message,
  text: string,
): Promise<void> {
  const entry: Rejected = {};
  rejected.set(message.id, entry);
  try {
    const reply = await message.reply({
      content: `${text}\n-# Both messages disappear in 1 minute: copy your text if you want to keep it.`,
    });
    if (rejected.get(message.id) !== entry) {
      await reply.delete(); // corrigé pendant l'envoi de la réponse
      return;
    }
    entry.reply = reply;
    eraseLater(rejected, message.id, entry, [reply, message]);
  } catch {
    /* le message a pu disparaître entre-temps */
    if (rejected.get(message.id) === entry) rejected.delete(message.id);
  }
}

/**
 * Prévient l'auteur que sa review modifiée est sortie du site. Son message reste ;
 * remis au format, le rattrapage quotidien le reprend (cf. resync.ts).
 */
async function explainRemoval(rejected: Map<string, Rejected>, message: Message): Promise<void> {
  try {
    const reply = await message.reply({
      content:
        '⚠️ Your edited review no longer matches the format, so it was removed from the site. ' +
        'Edit it again and it will be back within a day, or delete it and post a new one:\n' +
        '```\nX/5\nYour review text here (at least 3 characters)\n```',
    });
    // Rangé sous la réponse, pas sous le message : lui reste, et peut être réédité.
    const entry: Rejected = {};
    rejected.set(reply.id, entry);
    eraseLater(rejected, reply.id, entry, [reply]);
  } catch {
    /* le message a pu disparaître entre-temps */
  }
}

/** Tente le dépôt d'une review depuis un message ; renvoie l'erreur éventuelle. */
export function tryAddReview(store: Store, message: Message): ReviewRejection | null {
  // Un post connu mais pas encore rempli (id NULL) garde la review par son slug,
  // comme le resync : le `fillCharacterIds` du prochain forum-sync (ou resync)
  // lui pose son id. Seul un thread absent de la base est ignoré.
  const thread = store.threadOf(message.channelId);
  if (!thread) return 'unknown_thread';
  const { characterId, slug } = thread;
  // Le même message déjà indexé (un resync l'a lu avant que son événement
  // n'arrive) : c'est sa review, pas un doublon à effacer.
  if (store.hasMessage(message.id)) return null;
  const duplicate =
    characterId !== null
      ? store.hasReview(characterId, message.author.id)
      : store.hasReviewBySlug(slug, message.author.id);
  if (duplicate) return 'duplicate';

  const parsed = parseReview(message.content);
  if (!parsed) return 'bad_format';

  const text = sanitizeReviewText(parsed.text, config.reviews.maxTextLength);
  if (!text) return 'empty_after_sanitize';

  store.addReview({
    messageId: message.id,
    threadId: message.channelId,
    characterId,
    slug,
    userId: message.author.id,
    username: message.author.username,
    displayName: message.member?.displayName ?? message.author.displayName,
    avatar: message.author.avatar,
    rating: parsed.rating,
    text,
    createdAt: message.createdAt.toISOString(),
  });
  logger.info('review ajoutée', {
    characterId,
    slug,
    userId: message.author.id,
    rating: parsed.rating,
  });
  return null;
}

/** Un événement du gateway tel que Discord l'envoie : les seuls champs lus ici. */
export interface RawPacket {
  t: string | null;
  d?: {
    id?: string;
    ids?: string[];
    channel_id?: string;
    message_id?: string;
    user_id?: string;
    member?: { roles?: string[] };
  } | null;
}

/** Le fil dont un événement brut change les reviews, sinon undefined. */
function touchedThread({ t, d }: RawPacket, botId: string | undefined): string | undefined {
  if (!t || !d) return undefined;
  if (t === 'THREAD_DELETE') return d.id;
  if (!t.startsWith('MESSAGE_')) return undefined;
  if (d.user_id !== undefined && d.user_id === botId) return undefined;
  return d.channel_id;
}

/**
 * Un écouteur dont une erreur (base pleine, verrouillée…) va au journal : lancée
 * depuis un événement, elle arrêterait le bot.
 */
function guarded<A extends unknown[]>(
  name: string,
  fn: (...args: A) => void,
): (...args: A) => void {
  return (...args) => {
    try {
      fn(...args);
    } catch (e) {
      logger.error(`listener ${name} en erreur`, e);
    }
  };
}

/**
 * Branche tous les events du forum reviews sur le client. Rend de quoi effacer
 * tout de suite les messages refusés en attente, à appeler avant un arrêt : leur
 * minuteur ne lui survit pas.
 */
export function attachReviewListeners(client: Client, store: Store): () => Promise<void> {
  const inForum = (parentId: string | null | undefined): boolean =>
    parentId === config.reviews.forumChannelId;

  // Rejoindre les nouveaux posts (nécessaire pour recevoir leurs messages).
  client.on(Events.ThreadCreate, (thread) => {
    if (inForum(thread.parentId) && !thread.joined) void thread.join().catch(() => {});
  });

  const rejected = new Map<string, Rejected>();
  const rolesOf = (message: Message): string[] | null =>
    message.member ? [...message.member.roles.cache.keys()] : null;

  /**
   * Dépose la review d'un message : null si elle est dans l'index, sinon ce qu'il
   * faut dire à l'auteur (chaîne vide : rien, ce n'est pas un post de review).
   */
  const deposit = (message: Message, roles: string[] | null): string | null => {
    // Garde-fous de dépôt (âge de compte, rôles) — les mêmes que le resync.
    const gate = reviewGate(message.author.createdTimestamp, roles, Date.now(), config.reviews);
    if (!gate.allowed) return `❌ ${gate.reason}`;
    const rejection = tryAddReview(store, message);
    return rejection === null ? null : (REJECTION_MESSAGES[rejection] ?? '');
  };
  /** Amorce des votes — le resync sait que ces deux-là sont du bot. */
  const seedVotes = async (message: Message): Promise<void> => {
    await message.react('✅').catch(() => {});
    await message.react('👍').catch(() => {});
    await message.react('👎').catch(() => {});
  };

  /** `roles` : ceux de l'événement, quand le message a été relu sans son membre. */
  const onMessage = async (message: Message, roles = rolesOf(message)): Promise<void> => {
    // `system` : post renommé, message épinglé… Discord les écrit au nom du membre.
    if (message.author.bot || message.system) return;
    if (!inForum(message.channel.isThread() ? message.channel.parentId : null)) return;
    const explain = deposit(message, roles);
    if (explain === null) await seedVotes(message);
    else if (explain) await explainAndDelete(rejected, message, explain);
  };
  client.on(Events.MessageCreate, (message) => {
    void onMessage(message).catch((e) => logger.error('listener messageCreate en erreur', e));
  });

  // Un message édité : la review suit (note, texte) ou sort de l'index si elle
  // n'est plus au format. Un message refusé et corrigé à temps est déposé et
  // reste. Un autre message qui n'est pas une review ne change rien.
  const onEdit = (message: Message, roles = rolesOf(message)): void => {
    const pending = rejected.get(message.id);
    if (pending) {
      if (deposit(message, roles) !== null) return;
      rejected.delete(message.id);
      clearTimeout(pending.timer);
      void pending.reply?.delete().catch(() => {});
      void seedVotes(message);
      return;
    }
    const { maxTextLength } = config.reviews;
    const outcome = applyEdit(store, message.id, message.content, maxTextLength);
    if (outcome === 'not_a_review') return;
    const what = outcome === 'updated' ? 'modifiée' : 'retirée (plus au format après édition)';
    logger.info(`review ${what}`, { messageId: message.id });
    if (outcome === 'removed') void explainRemoval(rejected, message);
  };
  const onUpdate = guarded(
    'messageUpdate',
    (oldMessage: Message | PartialMessage, newMessage: Message | PartialMessage) => {
      if (newMessage.partial || newMessage.author?.bot !== false || newMessage.content == null)
        return;
      if (!oldMessage.partial && oldMessage.content === newMessage.content) return; // aperçu de lien…
      onEdit(newMessage);
    },
  );
  client.on(Events.MessageUpdate, onUpdate);

  /**
   * Événement d'un post de l'index absent du cache : discord.js ne l'émet pas,
   * ou incomplet. Le message se relit sur Discord, ce qui remet aussi le fil en
   * cache, puis suit le chemin du direct ; le score est relu, pas ajouté.
   */
  const onUncached = async ({ t, d }: RawPacket, threadId: string): Promise<void> => {
    const messageId = d?.message_id ?? d?.id;
    if (!messageId) return;
    const thread = await client.channels.fetch(threadId);
    if (!thread?.isThread() || !inForum(thread.parentId)) return;
    const message = await thread.messages.fetch({ message: messageId, force: true });
    if (t === 'MESSAGE_CREATE') {
      await onMessage(message, d?.member?.roles ?? null);
      return;
    }
    if (t === 'MESSAGE_UPDATE') {
      onEdit(message, d?.member?.roles ?? null);
    }
    rescoreFromReactions(store, message.id, message.reactions.cache);
  };

  // L'événement brut passe avant le traitement de discord.js, fil en cache ou non.
  const onRaw = guarded('raw', (packet: RawPacket) => {
    const threadId = touchedThread(packet, client.user?.id);
    if (!threadId) return;
    noteThreadActivity(threadId); // un resync en cours relira ce fil

    const { t, d } = packet;
    if (t === 'THREAD_DELETE') {
      if (store.removeThread(threadId)) {
        logger.info('post supprimé — retiré de l’index avec ses reviews', { threadId });
      }
    } else if (t === 'MESSAGE_DELETE' || t === 'MESSAGE_DELETE_BULK') {
      const n = store.removeReviewsByMessages(d?.ids ?? (d?.id ? [d.id] : []));
      if (n > 0) logger.info('review(s) supprimée(s)', { threadId, count: n });
    } else if (!client.channels.cache.has(threadId) && store.threadOf(threadId)) {
      void onUncached(packet, threadId).catch((e) =>
        logger.warn('événement d’un fil hors cache non traité', e),
      );
    }
  });
  client.on(Events.Raw, onRaw);

  const onReaction = guarded(
    'réaction',
    (
      reaction: MessageReaction | PartialMessageReaction,
      user: User | PartialUser,
      isAdd: boolean,
    ): void => {
      if (user.bot) return;
      const parentId = reaction.message.channel?.isThread()
        ? reaction.message.channel.parentId
        : null;
      if (!inForum(parentId)) return;
      const emoji = reaction.emoji.name;
      if (emoji !== '👍' && emoji !== '👎') return;
      const delta = (emoji === '👍' ? 1 : -1) * (isAdd ? 1 : -1);
      store.applyVote(reaction.message.id, delta);
    },
  );

  client.on(Events.MessageReactionAdd, (reaction, user) => onReaction(reaction, user, true));
  client.on(Events.MessageReactionRemove, (reaction, user) => onReaction(reaction, user, false));

  // Toutes les réactions retirées d'un coup : plus aucun vote.
  const onReactionsCleared = guarded('réactions vidées', (message: { id: string }) => {
    store.setScore(message.id, 0);
  });
  client.on(Events.MessageReactionRemoveAll, onReactionsCleared);

  // Une réaction 👍 ou 👎 vidée en entier : le score se relit sur Discord (le
  // message en cache n'a pas forcément l'état des autres réactions).
  client.on(Events.MessageReactionRemoveEmoji, (reaction) => {
    const emoji = reaction.emoji.name;
    if (emoji !== '👍' && emoji !== '👎') return;
    const parentId = reaction.message.channel?.isThread()
      ? reaction.message.channel.parentId
      : null;
    if (!inForum(parentId)) return;
    void reaction.message
      .fetch()
      .then((message) => rescoreFromReactions(store, message.id, message.reactions.cache))
      .catch((e) => logger.warn('score non recalculé après retrait d’une réaction', e));
  });

  return async () => {
    const pending = [...rejected.values()];
    rejected.clear();
    await Promise.all(
      pending.map((entry) => {
        clearTimeout(entry.timer);
        return entry.erase?.() ?? Promise.resolve();
      }),
    );
  };
}
