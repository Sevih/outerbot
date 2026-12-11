/**
 * Enregistrement des slash commands auprès de Discord (scope guild : mise à
 * jour instantanée). Un seul code pour le script `pnpm deploy-commands` et
 * pour `/admin commands`.
 */
import { Routes, type REST } from 'discord.js';
import type { Command } from './types.js';

export interface RegisterIds {
  clientId: string;
  guildId: string;
}

/** Remplace les commandes de la guilde par `list` ; rend leurs noms, dans l'ordre. */
export async function registerCommands(
  rest: Pick<REST, 'put'>,
  ids: RegisterIds,
  list: readonly Command[],
): Promise<string[]> {
  const body = list.map((c) => c.data.toJSON());
  await rest.put(Routes.applicationGuildCommands(ids.clientId, ids.guildId), { body });
  return body.map((c) => c.name);
}
