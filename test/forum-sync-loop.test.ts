/** Boucle du forum-sync : site pas prêt au démarrage, nouvel essai 10 min après et non 6 h. */
import type { Client } from 'discord.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(process.env, {
    GUILD_ID: 'g1',
    DISCORD_TOKEN: 'jeton-de-test',
    CLIENT_ID: 'c1',
    ADMIN_USER_ID: 'a1',
    REVIEW_FORUM_ID: 'forum',
  });
});
const { getCharacters } = vi.hoisted(() => ({ getCharacters: vi.fn<() => Promise<unknown[]>>() }));
vi.mock('../src/wiki/client.js', () => ({ wiki: { getCharacters } }));

import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { startForumSyncLoop } from '../src/reviews/forum-sync.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it('échec : nouvel essai dans 10 min ; réussite : passage suivant 6 h après', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  getCharacters.mockRejectedValueOnce(new Error('site pas prêt')).mockResolvedValue([]);
  const store = new Store(openDb(':memory:'));
  startForumSyncLoop({} as Client, store);
  await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
  expect(getCharacters).toHaveBeenCalledOnce();
  expect(store.getMeta('lastForumSync')).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(getCharacters).toHaveBeenCalledTimes(2);
  expect(store.getMeta('lastForumSync')).toBeDefined();
  await vi.advanceTimersByTimeAsync(6 * 3_600_000 - 1);
  expect(getCharacters).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(getCharacters).toHaveBeenCalledTimes(3);
});
