/**
 * /admin commands — réenregistre les slash commands depuis Discord avec le
 * même code que `pnpm deploy-commands` (registerCommands), réservé à l'admin,
 * réponse éphémère avec le nombre et les noms.
 */
import { MessageFlags, Routes, type ChatInputCommandInteraction } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(process.env, {
    GUILD_ID: 'g1',
    DISCORD_TOKEN: 'jeton-de-test',
    CLIENT_ID: 'c1',
    ADMIN_USER_ID: 'a1',
    REVIEW_FORUM_ID: 'forum',
  });
});

const { resyncFromDiscord } = vi.hoisted(() => ({ resyncFromDiscord: vi.fn() }));
vi.mock('../src/reviews/resync.js', () => ({ resyncFromDiscord }));

import { adminCommand } from '../src/commands/admin.js';
import { commands } from '../src/commands/index.js';
import { registerCommands } from '../src/commands/register.js';
import type { Store } from '../src/db/store.js';

const ctx = { store: {} as Store };

/** Interaction minimale : ce que la sous-commande `commands` touche, rien d'autre. */
function fakeInteraction(userId: string) {
  const put = vi.fn(() => Promise.resolve([]));
  const interaction = {
    user: { id: userId },
    options: { getSubcommand: () => 'commands' },
    client: { rest: { put } },
    reply: vi.fn(() => Promise.resolve()),
    deferReply: vi.fn(() => Promise.resolve()),
    editReply: vi.fn(() => Promise.resolve()),
  };
  return { interaction, put };
}

describe('registerCommands', () => {
  it('PUT de toutes les commandes sur la route de la guilde, noms rendus dans l’ordre', async () => {
    const put = vi.fn(() => Promise.resolve([]));
    const names = await registerCommands({ put }, { clientId: 'c1', guildId: 'g1' }, commands);
    expect(put).toHaveBeenCalledOnce();
    expect(put).toHaveBeenCalledWith(Routes.applicationGuildCommands('c1', 'g1'), {
      body: commands.map((c) => c.data.toJSON()),
    });
    expect(names).toEqual(commands.map((c) => c.data.name));
  });
});

describe('/admin commands', () => {
  it('la sous-commande est déclarée', () => {
    const subs = adminCommand.data.toJSON().options?.map((o) => o.name);
    expect(subs).toContain('commands');
  });

  it('admin : enregistre via le REST du client, réponse éphémère avec nombre et noms', async () => {
    const { interaction, put } = fakeInteraction('a1');
    await adminCommand.execute(interaction as unknown as ChatInputCommandInteraction, ctx);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(put).toHaveBeenCalledWith(Routes.applicationGuildCommands('c1', 'g1'), {
      body: commands.map((c) => c.data.toJSON()),
    });
    const names = commands.map((c) => `/${c.data.name}`).join(', ');
    expect(interaction.editReply).toHaveBeenCalledWith(
      `✅ ${commands.length} commande(s) enregistrée(s) : ${names}`,
    );
  });

  it('autre utilisateur : « Admin only », rien d’enregistré', async () => {
    const { interaction, put } = fakeInteraction('u2');
    await adminCommand.execute(interaction as unknown as ChatInputCommandInteraction, ctx);

    expect(put).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: '❌ Admin only.',
      flags: MessageFlags.Ephemeral,
    });
  });
});

describe('/admin resync', () => {
  it('post non relié : conseille de renommer, pas /admin link ; tient sous 2000 caractères', async () => {
    const names = Array.from({ length: 100 }, (_, i) => `Un nom de post assez long ${i}`);
    resyncFromDiscord.mockResolvedValue({
      reviews: 1000,
      threads: 1000,
      refused: 1000,
      unresolved: names,
      incomplete: names,
    });
    const { interaction } = fakeInteraction('a1');
    interaction.options.getSubcommand = () => 'resync';
    await adminCommand.execute(interaction as unknown as ChatInputCommandInteraction, ctx);
    const [text] = interaction.editReply.mock.calls[0] as unknown as [string];
    expect(text).toContain('renommer au nom exact');
    expect(text).not.toContain('/admin link');
    expect(text.length).toBeLessThanOrEqual(2000);
  });
});
