/**
 * Enregistre les slash commands auprès de Discord (scope guild — mise à jour
 * instantanée) : `pnpm deploy-commands`. Une fois le bot déployé, `/admin
 * commands` fait la même chose depuis Discord ; ce script reste nécessaire
 * pour le tout premier enregistrement de cette sous-commande.
 */
import { REST } from 'discord.js';
import { config } from './config.js';
import { commands } from './commands/index.js';
import { registerCommands } from './commands/register.js';

const rest = new REST().setToken(config.discord.token);
const names = await registerCommands(rest, config.discord, commands);
console.log(`✅ ${names.length} commande(s) enregistrée(s) : ${names.join(', ')}`);
