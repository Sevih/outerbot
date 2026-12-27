/**
 * /admin — les gestes d'exploitation, DANS Discord (fini les scripts SSH du
 * bot V2) :
 *   sync    — crée les posts forum des nouveaux persos (le cron le fait déjà,
 *             ceci force sans attendre) ;
 *   resync  — reconstruit tout l'index reviews depuis Discord (migration,
 *             réparation) ;
 *   link    — pose/màj le thread de build curé d'un perso (ex-threads.json) ;
 *   unlink  — le retire ;
 *   commands — réenregistre les slash commands auprès de Discord (même code
 *             que `pnpm deploy-commands`), à lancer après un déploiement qui
 *             ajoute ou change une commande.
 * link/unlink : l'autocomplétion montre le NOM du perso et rend son id.
 * Réservé à l'admin par l'ADMIN_USER_ID, vérifié À L'EXÉCUTION (les autres
 * reçoivent « Admin only » en éphémère). PAS de defaultMemberPermissions=0 :
 * ça masque la commande à quiconque n'a pas la permission Administrateur du
 * serveur — y compris à l'admin du BOT, qui ne l'a pas sur EvaMains (constaté).
 */
import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { config } from '../config.js';
import { syncForumPosts } from '../reviews/forum-sync.js';
import { resyncFromDiscord } from '../reviews/resync.js';
import { joinWithin } from '../lib/text.js';
import { wiki } from '../wiki/client.js';
import { safeAutocompleteChoices } from './helpers.js';
import { registerCommands } from './register.js';
import type { Command } from './types.js';

/** Extrait l'id de thread d'un lien Discord (ou accepte l'id nu). */
function threadIdFrom(input: string): string | null {
  const m = input.match(/discord\.com\/channels\/\d+\/(\d+)/) ?? input.match(/^(\d{15,})$/);
  return m ? m[1]! : null;
}

/** Longueur d'une liste de noms dans une réponse : deux tiennent sous les 2000 de Discord. */
const LIST_MAX = 800;

export const adminCommand: Command = {
  data: new SlashCommandBuilder()
    .setName('admin')
    .setDescription('Outerbot administration')
    .addSubcommand((s) =>
      s.setName('sync').setDescription('Create forum posts for new characters now'),
    )
    .addSubcommand((s) =>
      s.setName('resync').setDescription('Rebuild the whole review index from Discord'),
    )
    .addSubcommand((s) =>
      s
        .setName('link')
        .setDescription('Set the curated build thread for a character')
        .addStringOption((o) =>
          o
            .setName('character')
            .setDescription('Character')
            .setRequired(true)
            .setAutocomplete(true),
        )
        .addStringOption((o) =>
          o.setName('thread').setDescription('Build thread link or id').setRequired(true),
        )
        .addStringOption((o) => o.setName('infographic').setDescription('Infographic link or id')),
    )
    .addSubcommand((s) =>
      s
        .setName('unlink')
        .setDescription('Remove the curated build thread of a character')
        .addStringOption((o) =>
          o
            .setName('character')
            .setDescription('Character')
            .setRequired(true)
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((s) =>
      s.setName('commands').setDescription('Re-register the slash commands with Discord'),
    ),

  async autocomplete(interaction) {
    const characters = await wiki.getCharacters();
    await safeAutocompleteChoices(
      interaction,
      characters.map((c) => ({ name: c.name, value: c.id })),
    );
  },

  async execute(interaction, { store }) {
    if (interaction.user.id !== config.discord.adminUserId) {
      await interaction.reply({ content: '❌ Admin only.', flags: MessageFlags.Ephemeral });
      return;
    }

    const sub = interaction.options.getSubcommand();

    if (sub === 'sync') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const report = await syncForumPosts(interaction.client, store, true);
      if (report.busy) {
        await interaction.editReply('⏳ Un sync est déjà en cours — réessaie dans une minute.');
        return;
      }
      await interaction.editReply(
        report.created.length || report.failed.length
          ? `✅ ${report.created.length} post(s) créé(s)` +
              (report.created.length ? ` : ${joinWithin(report.created, LIST_MAX)}` : '') +
              (report.failed.length ? ` · ⚠ échec(s) : ${joinWithin(report.failed, LIST_MAX)}` : '')
          : `✓ Rien à créer — les ${report.total} persos ont leur post.`,
      );
      return;
    }

    if (sub === 'resync') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const report = await resyncFromDiscord(interaction.client, store);
      await interaction.editReply(
        `✅ Resync : ${report.reviews} review(s) sur ${report.threads} thread(s).` +
          (report.refused
            ? ` ${report.refused} écartée(s) (âge de compte ou rôle de dépôt).`
            : '') +
          (report.unresolved.length
            ? `\n⚠ Posts non reliés (renommer au nom exact du perso, ou supprimer le doublon, puis /admin resync) : ${joinWithin(report.unresolved, LIST_MAX)}`
            : '') +
          (report.incomplete.length
            ? `\n⚠ Lecture incomplète, anciennes reviews gardées (relancer) : ${joinWithin(report.incomplete, LIST_MAX)}`
            : ''),
      );
      return;
    }

    if (sub === 'commands') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      // Import à l'exécution : index.ts importe ce fichier (cycle au chargement sinon).
      const { commands } = await import('./index.js');
      const names = await registerCommands(interaction.client.rest, config.discord, commands);
      await interaction.editReply(
        `✅ ${names.length} commande(s) enregistrée(s) : ${names.map((n) => `/${n}`).join(', ')}`,
      );
      return;
    }

    if (sub === 'link') {
      const characterId = interaction.options.getString('character', true);
      const character = (await wiki.getCharacters()).find((c) => c.id === characterId);
      if (!character) {
        await interaction.reply({
          content: '❌ Unknown character — pick one from the list.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const thread = threadIdFrom(interaction.options.getString('thread', true));
      const infoRaw = interaction.options.getString('infographic');
      const info = infoRaw ? threadIdFrom(infoRaw) : null;
      if (!thread || (infoRaw && !info)) {
        await interaction.reply({
          content: '❌ Invalid thread link/id.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      store.setBuildThread(character.id, character.slug, thread, info ?? undefined);
      await interaction.reply({
        content: `✅ Build thread lié pour **${character.name}**.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === 'unlink') {
      const characterId = interaction.options.getString('character', true);
      // Le nom pour la réponse ; un perso que le site ne sert plus se retire par son id.
      const name =
        (await wiki.getCharacters().catch(() => [])).find((c) => c.id === characterId)?.name ??
        characterId;
      const removed = store.removeBuildThread(characterId);
      await interaction.reply({
        content: removed ? `✅ Lien retiré pour **${name}**.` : `— Aucun lien pour **${name}**.`,
        flags: MessageFlags.Ephemeral,
      });
    }
  },
};
