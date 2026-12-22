/** /guide — liens vers les guides du wiki, par catégorie ou par titre. */
import { EmbedBuilder, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { config } from '../config.js';
import { fitLines } from '../lib/text.js';
import { wiki, type WikiGuide } from '../wiki/client.js';
import { joinUrl } from '../wiki/links.js';
import type { Command } from './types.js';

/** « world-boss » → « World Boss ». */
const pretty = (slug: string): string =>
  slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/**
 * Le guide demandé : « catégorie/slug » (valeur d'une suggestion), slug seul, ou
 * titre tapé sans choisir de suggestion, entier ou en partie s'il est le seul.
 */
export function findGuide(guides: readonly WikiGuide[], ref: string): WikiGuide | undefined {
  const typed = ref.trim().toLowerCase();
  if (!typed) return undefined;
  const exact =
    guides.find((g) => `${g.category}/${g.slug}` === typed) ??
    guides.find((g) => g.slug === typed) ??
    guides.find((g) => g.title.toLowerCase() === typed);
  if (exact) return exact;
  const partial = guides.filter((g) => g.title.toLowerCase().includes(typed));
  return partial.length === 1 ? partial[0] : undefined;
}

export const guideCommand: Command = {
  data: new SlashCommandBuilder()
    .setName('guide')
    .setDescription('Find a guide by category or name')
    .addStringOption((o) =>
      o.setName('category').setDescription('Guide category').setAutocomplete(true),
    )
    .addStringOption((o) => o.setName('guide').setDescription('Guide title').setAutocomplete(true)),

  async autocomplete(interaction) {
    const focusedOption = interaction.options.getFocused(true);
    const focused = interaction.options.getFocused().toLowerCase();
    const guides = await wiki.getGuides();

    if (focusedOption.name === 'category') {
      const categories = [...new Set(guides.map((g) => g.category))];
      const choices = categories
        .map((c) => ({ name: pretty(c), value: c }))
        .filter((c) => c.name.toLowerCase().includes(focused))
        .slice(0, 25);
      await interaction.respond(choices).catch(() => {});
      return;
    }

    const category = interaction.options.getString('category');
    const pool = category ? guides.filter((g) => g.category === category) : guides;
    const choices = pool
      .filter((g) => g.title.toLowerCase().includes(focused))
      .slice(0, 25)
      // value = « catégorie/slug » : l'exécution retrouve le guide sans ambiguïté.
      .map((g) => ({ name: g.title, value: `${g.category}/${g.slug}` }));
    await interaction.respond(choices).catch(() => {});
  },

  async execute(interaction) {
    const category = interaction.options.getString('category');
    const guideRef = interaction.options.getString('guide');
    const guides = await wiki.getGuides();

    if (!category && !guideRef) {
      // Un des deux seuls chemins écrits par le bot, nu comme les `href` du contrat :
      // le proxy du site (`src/proxy.ts` d'outerpedia) y ajoute la langue par réécriture.
      await interaction.reply(`📚 [Browse all guides](${config.siteBaseUrl}/guides)`);
      return;
    }

    if (guideRef) {
      const guide = findGuide(guides, guideRef);
      if (!guide) {
        await interaction.reply({ content: '❌ Guide not found.', flags: MessageFlags.Ephemeral });
        return;
      }
      // Sans `href` du site, le titre reste sans lien.
      const label = `${pretty(guide.category)} : ${guide.title}`;
      const page = joinUrl(config.siteBaseUrl, guide.href);
      await interaction.reply(`📖 ${page ? `[${label}](${page})` : label}`);
      return;
    }

    const inCategory = guides.filter((g) => g.category === category);
    if (inCategory.length === 0) {
      await interaction.reply({
        content: `❌ No guides found in category \`${category}\`.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    // En embed : ses 4096 caractères laissent la place aux liens.
    const embed = new EmbedBuilder()
      .setTitle(`📂 ${pretty(category!)}`)
      .setColor(0xe53e3e)
      .setDescription(
        fitLines(
          null,
          inCategory.map((g) => {
            const page = joinUrl(config.siteBaseUrl, g.href);
            return `• ${page ? `[${g.title}](${page})` : g.title}`;
          }),
          4096,
        ),
      );
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
};
