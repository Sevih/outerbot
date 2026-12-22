/** /guide — un titre tapé à la main, et une catégorie dont chaque ligne a son lien. */
import type { ChatInputCommandInteraction, EmbedBuilder } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(process.env, {
    GUILD_ID: 'g1',
    DISCORD_TOKEN: 'jeton-de-test',
    CLIENT_ID: 'c1',
    ADMIN_USER_ID: 'a1',
    REVIEW_FORUM_ID: 'forum',
    SITE_BASE_URL: 'https://site.example',
  });
});
const { GUIDES } = vi.hoisted(() => ({
  GUIDES: [
    { category: 'boss', slug: 'dragon', title: 'Red Dragon', href: '/guides/boss/dragon' },
    { category: 'boss', slug: 'drake', title: 'Red Drake', href: '/guides/boss/drake' },
  ],
}));
vi.mock('../src/wiki/client.js', () => ({
  wiki: { getGuides: () => Promise.resolve(GUIDES) },
}));

import { findGuide, guideCommand } from '../src/commands/guide.js';
import type { Store } from '../src/db/store.js';

describe('findGuide', () => {
  it('suggestion, slug, titre tapé, partie de titre sans ambiguïté', () => {
    for (const ref of ['boss/dragon', 'dragon', 'red DRAGON ', 'gon'])
      expect(findGuide(GUIDES, ref)?.slug).toBe('dragon');
    expect(findGuide(GUIDES, 'red')).toBeUndefined();
    expect(findGuide(GUIDES, ' ')).toBeUndefined();
  });
});

it('catégorie : chaque guide est un lien', async () => {
  const reply = vi.fn<(r: { embeds: EmbedBuilder[] }) => Promise<void>>().mockResolvedValue();
  const interaction = {
    options: { getString: (name: string) => (name === 'category' ? 'boss' : null) },
    reply,
  } as unknown as ChatInputCommandInteraction;
  await guideCommand.execute(interaction, { store: {} as Store });
  expect(reply.mock.calls[0]![0].embeds[0]!.toJSON().description).toBe(
    '• [Red Dragon](https://site.example/guides/boss/dragon)\n' +
      '• [Red Drake](https://site.example/guides/boss/drake)',
  );
});
