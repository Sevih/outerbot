/**
 * outerbot — point d'entrée. Ordre de boot :
 *   1. config (fail-fast si un secret manque) → db → client Discord ;
 *   2. à la connexion : listeners reviews, boucle d'annonces (coupons +
 *      journal du site), API HTTP, boucle de forum-sync ;
 *   3. si la base est VIDE de threads (premier démarrage / migration), un
 *      resync complet depuis Discord reconstruit l'index tout seul, AVANT le
 *      forum-sync, et se retente tant qu'il échoue ;
 *   4. sinon l'index se rattrape en arrière-plan (ce qui s'est passé pendant
 *      l'arrêt), puis une fois par jour, et après une coupure de Discord dont
 *      les événements sont perdus.
 * Arrêt propre sur SIGTERM/SIGINT (Docker stop).
 */
import { Client, Events, GatewayIntentBits, MessageFlags } from 'discord.js';
import { config } from './config.js';
import { openDb } from './db/db.js';
import { Store } from './db/store.js';
import { watchGateway } from './lib/gateway.js';
import { logger } from './lib/logger.js';
import { consume } from './lib/rate-limiter.js';
import { commandsByName } from './commands/index.js';
import { REVIEW_PARTIALS, attachReviewListeners } from './reviews/listener.js';
import { startForumSyncLoop } from './reviews/forum-sync.js';
import { startAnnounceLoop } from './announce/announcer.js';
import { resyncFromDiscord } from './reviews/resync.js';
import { indexThenStart, startRetryLoop } from './reviews/boot.js';
import { startHttpServer } from './http/server.js';

const db = openDb(config.db.path);
const store = new Store(db);

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions,
  ],
  partials: REVIEW_PARTIALS,
});

const eraseRejected = attachReviewListeners(client, store);

// Posé quand la boucle de rattrapage démarre ; avant, l'index se lit de toute façon.
let catchUpNow: (() => void) | undefined;
const stopWatching = watchGateway(client, () => catchUpNow?.());

client.once(Events.ClientReady, (ready) => {
  logger.info(`connecté : ${ready.user.tag}`);

  // Les annonces ne dépendent pas de l'index des reviews : elles partent tout
  // de suite, quoi qu'il arrive au resync.
  startAnnounceLoop(client, store);

  // Base sans threads (premier démarrage, volume perdu) : resync AVANT le
  // forum-sync, retenté chaque minute tant qu'il échoue (cf. reviews/boot.ts).
  // « Vide » compte tous les posts, remplis ou non : une base d'avant v3 (ids
  // encore NULL) n'est pas vide, le forum-sync la remplit.
  if (store.countThreads() === 0) logger.info('base vide — resync complet depuis Discord…');
  void indexThenStart({
    isEmpty: () => store.countThreads() === 0,
    resync: () => resyncFromDiscord(client, store),
    // Rattrapage d'abord : un post supprimé pendant l'arrêt doit être sorti de
    // l'index pour que le forum-sync, qui attend derrière lui, le recrée.
    start: () => {
      catchUpNow = startRetryLoop({
        run: () => resyncFromDiscord(client, store, { catchUp: true }),
        onError: (e) => logger.error('rattrapage de l’index échoué — nouvel essai dans 10 min', e),
        everyMs: config.catchUpIntervalMs,
        retryMs: 10 * 60_000,
      });
      startForumSyncLoop(client, store);
    },
    onError: (e) => logger.error('resync de démarrage échoué — nouvel essai dans 1 min', e),
    retryMs: 60_000,
  });
});

client.on(Events.InteractionCreate, (interaction) => {
  if (interaction.isChatInputCommand()) {
    const command = commandsByName.get(interaction.commandName);
    if (!command) return;

    // Rate limit par utilisateur (l'admin en est exempt).
    if (interaction.user.id !== config.discord.adminUserId) {
      const check = consume(interaction.user.id);
      if (!check.allowed) {
        void interaction
          .reply({
            content: `⏳ Too many requests. Please wait ${check.retryInS}s.`,
            flags: MessageFlags.Ephemeral,
          })
          .catch(() => {});
        return;
      }
    }

    void command.execute(interaction, { store }).catch(async (e: unknown) => {
      logger.error(`commande /${interaction.commandName} en erreur`, e);
      const msg = { content: '❌ An error occurred.', flags: MessageFlags.Ephemeral } as const;
      if (interaction.replied || interaction.deferred)
        await interaction.followUp(msg).catch(() => {});
      else await interaction.reply(msg).catch(() => {});
    });
    return;
  }

  if (interaction.isAutocomplete()) {
    const command = commandsByName.get(interaction.commandName);
    void command?.autocomplete?.(interaction, { store }).catch((e: unknown) => {
      logger.error(`autocomplete /${interaction.commandName} en erreur`, e);
    });
  }
});

const httpServer = startHttpServer(store, client);

let stopping = false;
const shutdown = (signal: string): void => {
  if (stopping) return;
  stopping = true;
  logger.info(`${signal} reçu — arrêt propre`);
  httpServer.close();
  stopWatching();
  // Trois secondes au plus : Docker en laisse dix avant de couper net.
  const limit = new Promise((r) => setTimeout(r, 3_000));
  void Promise.race([eraseRejected(), limit])
    .then(() => client.destroy())
    .finally(() => {
      db.close();
      process.exit(0);
    });
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

void client.login(config.discord.token);
