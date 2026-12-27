/**
 * Suivi de la connexion à Discord. `client.isReady()` ne redescend jamais une
 * fois le client prêt : seul l'état de chaque connexion (« shard ») dit la
 * vérité. discord.js se reconnecte seul après une coupure (un essai toutes les
 * demi-secondes environ) ; un refus définitif (jeton changé, option retirée
 * côté Discord) ne se rouvre jamais, et redémarrer n'y changerait rien. Rien
 * n'arrête donc le bot ici : `/health` passe à 503 et le journal dit pourquoi.
 */
import { Events, Status, type Client } from 'discord.js';
import { logger } from './logger.js';

/** Le bot reçoit-il les événements de Discord, là, maintenant ? */
export function isConnected(client: Client): boolean {
  return client.isReady() && client.ws.shards.every((shard) => shard.status === Status.Ready);
}

/**
 * Journalise les coupures : une ligne au début, une au retour, quel que soit le
 * nombre d'essais entre les deux. `onNewSession` : reconnecté sans reprise de la
 * session, les événements de la coupure sont perdus. Rend de quoi taire le suivi
 * avant un arrêt voulu : discord.js y annonce une reconnexion, comme pour une coupure.
 */
export function watchGateway(client: Client, onNewSession: () => void): () => void {
  let started = false;
  let downSince: number | undefined;
  let errorLogged = false;
  let stopping = false;

  const back = (how: string): void => {
    if (downSince !== undefined) {
      const seconds = Math.round((Date.now() - downSince) / 1000);
      logger.info(`Discord : connexion rétablie après ${seconds} s (${how})`);
    }
    downSince = undefined;
    errorLogged = false;
  };

  client.on(Events.ShardReconnecting, () => {
    if (stopping || downSince !== undefined) return;
    downSince = Date.now();
    logger.warn('Discord : connexion perdue, reconnexion en cours');
  });
  client.on(Events.ShardDisconnect, (event) => {
    downSince ??= Date.now();
    logger.error(
      `Discord : connexion refusée définitivement (code ${event.code}), le bot ne reçoit plus rien. ` +
        'Vérifier le jeton et les options du bot côté Discord, puis redémarrer',
    );
  });
  client.on(Events.ShardError, (error) => {
    if (errorLogged) return;
    errorLogged = true;
    logger.error('Discord : erreur de connexion', error);
  });
  client.on(Events.ShardResume, () => back('session reprise'));
  client.on(Events.ShardReady, () => {
    back('nouvelle session');
    if (started) onNewSession();
    started = true;
  });
  return () => {
    stopping = true;
  };
}
