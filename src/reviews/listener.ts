/**
 * Listener du forum reviews — traduit les events Discord en mutations du store.
 *
 * Cycle de vie d'une review :
 *   message dans un thread du forum  → parse X/5 → store + réactions ✅👍👎 ;
 *   message édité                    → nouvelle note/texte, ou retirée si
 *                                      elle n'est plus au format ;
 *   réaction 👍/👎 (hors bot)        → ±1 sur le score ;
 *   réactions vidées (modération)    → score recalculé depuis Discord ;
 *   message supprimé, ou purgé       → review supprimée ;
 *   post supprimé                    → le post et ses reviews sortent de
 *                                      l'index (le forum-sync le recréera).
 * Un message invalide est expliqué puis effacé (le thread reste propre) ; un
 * thread inconnu du mapping est ignoré en silence.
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
import { Events } from 'discord.js';
import { config } from '../config.js';
import { logger } from '../lib/logger.js';
import type { Store } from '../db/store.js';
import { parseReview, reviewGate, sanitizeReviewText, type ReviewRejection } from './core.js';
import { applyEdit, rescoreFromReactions } from './index-events.js';
import { noteThreadActivity } from './thread-activity.js';

const REJECTION_MESSAGES: Record<ReviewRejection, string | null> = {
  duplicate: '⚠️ You already have a review for this character. Delete your previous one first.',
  bad_format:
    '❌ Invalid format. Please use:\n```\nX/5\nYour review text here (at least 3 characters)\n```',
  empty_after_sanitize: '❌ Your review text is empty after sanitization.',
  unknown_thread: null, // pas un thread de review — silence
};

/** Répond, laisse lire, puis efface la question ET la réponse. */
async function explainAndDelete(message: Message, text: string, ttlMs: number): Promise<void> {
  try {
    const reply = await message.reply({ content: text });
    setTimeout(() => void reply.delete().catch(() => {}), ttlMs);
    await message.delete().catch(() => {});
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
  d?: { id?: string; channel_id?: string; user_id?: string } | null;
}

/** Le fil dont un événement brut change les reviews, sinon undefined. */
function touchedThread({ t, d }: RawPacket, botId: string | undefined): string | undefined {
  if (!t || !d) return undefined;
  if (t === 'THREAD_DELETE') return d.id;
  if (!t.startsWith('MESSAGE_')) return undefined;
  if (d.user_id !== undefined && d.user_id === botId) return undefined;
  return d.channel_id;
}

/** Branche tous les events du forum reviews sur le client. */
export function attachReviewListeners(client: Client, store: Store): void {
  const inForum = (parentId: string | null | undefined): boolean =>
    parentId === config.reviews.forumChannelId;

  // Tout événement brut d'un fil, avant que discord.js ne le traite : un resync
  // en cours relira ce fil. Les réactions du bot (son amorce) ne comptent pas.
  client.on(Events.Raw, (packet: RawPacket) => {
    const threadId = touchedThread(packet, client.user?.id);
    if (threadId) noteThreadActivity(threadId);
  });

  // Rejoindre les nouveaux posts (nécessaire pour recevoir leurs messages).
  client.on(Events.ThreadCreate, (thread) => {
    if (inForum(thread.parentId) && !thread.joined) void thread.join().catch(() => {});
  });

  const onMessage = async (message: Message): Promise<void> => {
    if (message.author.bot) return;
    if (!inForum(message.channel.isThread() ? message.channel.parentId : null)) return;

    // Garde-fous de dépôt (âge de compte, rôles) — les mêmes que le resync.
    const gate = reviewGate(
      message.author.createdTimestamp,
      message.member ? [...message.member.roles.cache.keys()] : null,
      Date.now(),
      config.reviews,
    );
    if (!gate.allowed) {
      await explainAndDelete(message, `❌ ${gate.reason}`, 10_000);
      return;
    }

    const rejection = tryAddReview(store, message);
    if (rejection === null) {
      // Amorce des votes — le resync sait que ces deux-là sont du bot.
      await message.react('✅').catch(() => {});
      await message.react('👍').catch(() => {});
      await message.react('👎').catch(() => {});
      return;
    }
    const explain = REJECTION_MESSAGES[rejection];
    if (explain) await explainAndDelete(message, explain, 15_000);
  };
  client.on(Events.MessageCreate, (message) => {
    void onMessage(message).catch((e) => logger.error('listener messageCreate en erreur', e));
  });

  // Un message édité : la review suit (note, texte) ou sort de l'index si elle
  // n'est plus au format. Un message qui n'est pas une review ne change rien.
  client.on(Events.MessageUpdate, (oldMessage, newMessage) => {
    if (newMessage.partial || newMessage.author?.bot !== false || newMessage.content == null)
      return;
    if (!oldMessage.partial && oldMessage.content === newMessage.content) return; // aperçu de lien…
    const outcome = applyEdit(
      store,
      newMessage.id,
      newMessage.content,
      config.reviews.maxTextLength,
    );
    if (outcome === 'not_a_review') return;
    const what = outcome === 'updated' ? 'modifiée' : 'retirée (plus au format après édition)';
    logger.info(`review ${what}`, { messageId: newMessage.id });
  });

  // Suppression par clé : pas besoin de savoir de quel salon vient le message
  // (un fil hors cache n'a pas toujours son parent).
  client.on(Events.MessageDelete, (message: Message | PartialMessage) => {
    if (store.removeReviewByMessage(message.id)) {
      logger.info('review supprimée (message effacé)', { messageId: message.id });
    }
  });

  client.on(Events.MessageBulkDelete, (messages) => {
    const n = store.removeReviewsByMessages(messages.keys());
    if (n > 0) logger.info('reviews supprimées (purge)', { count: n });
  });

  client.on(Events.ThreadDelete, (thread) => {
    if (store.removeThread(thread.id)) {
      logger.info('post supprimé — retiré de l’index avec ses reviews', { threadId: thread.id });
    }
  });

  const onReaction = (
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
  };

  client.on(Events.MessageReactionAdd, (reaction, user) => onReaction(reaction, user, true));
  client.on(Events.MessageReactionRemove, (reaction, user) => onReaction(reaction, user, false));

  // Toutes les réactions retirées d'un coup : plus aucun vote.
  client.on(Events.MessageReactionRemoveAll, (message) => {
    store.setScore(message.id, 0);
  });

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
}
