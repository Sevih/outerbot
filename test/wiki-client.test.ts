/**
 * Cache des données du site : une commande Discord doit répondre en 3 s, même
 * quand le site traîne ou ne répond plus.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(process.env, {
    GUILD_ID: 'g1',
    DISCORD_TOKEN: 'jeton-de-test',
    CLIENT_ID: 'c1',
    ADMIN_USER_ID: 'a1',
    REVIEW_FORUM_ID: 'forum',
  });
});

import { WikiClient } from '../src/wiki/client.js';

const HOUR = 60 * 60 * 1000;
const guides = (title: string) => [{ category: 'c', slug: 's', title, href: '/guides/c/s' }];
const answer = (data: unknown) => Promise.resolve(Response.json(data));

let fetchMock: ReturnType<typeof vi.fn<() => Promise<Response>>>;
let wiki: WikiClient;

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn<() => Promise<Response>>();
  vi.stubGlobal('fetch', fetchMock);
  wiki = new WikiClient();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Une réponse du site qu'on libère à la main. */
function pending() {
  let resolve!: (r: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
  return (data: unknown) => resolve(Response.json(data));
}

describe('cache du client du site', () => {
  it('moins d’une heure : aucun nouvel appel', async () => {
    fetchMock.mockImplementation(() => answer(guides('A')));
    await wiki.getGuides();
    vi.advanceTimersByTime(HOUR - 1);
    expect(await wiki.getGuides()).toEqual(guides('A'));
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('périmé, site lent : l’ancienne donnée tout de suite, un seul refresh derrière', async () => {
    fetchMock.mockImplementationOnce(() => answer(guides('A')));
    await wiki.getGuides();
    vi.advanceTimersByTime(HOUR);
    const release = pending();
    expect(await wiki.getGuides()).toEqual(guides('A'));
    expect(await wiki.getGuides()).toEqual(guides('A'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    release(guides('B'));
    await vi.advanceTimersByTimeAsync(0);
    expect(await wiki.getGuides()).toEqual(guides('B'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('refresh en échec : l’ancienne donnée reste, avec ou sans `force`', async () => {
    fetchMock.mockImplementationOnce(() => answer(guides('A')));
    await wiki.getGuides();
    vi.advanceTimersByTime(HOUR);
    fetchMock.mockRejectedValue(new Error('site injoignable'));
    expect(await wiki.getGuides()).toEqual(guides('A'));
    await vi.advanceTimersByTimeAsync(0);
    expect(await wiki.getGuides(true)).toEqual(guides('A'));
  });

  it('`force` attend la donnée du moment', async () => {
    fetchMock.mockImplementationOnce(() => answer(guides('A')));
    await wiki.getGuides();
    fetchMock.mockImplementationOnce(() => answer(guides('B')));
    expect(await wiki.getGuides(true)).toEqual(guides('B'));
  });

  it('cache vide, site lent : renonce à 2 s, puis sert ce qui est arrivé', async () => {
    const release = pending();
    const first = wiki.getGuides();
    const failed = expect(first).rejects.toThrow('pas encore de réponse');
    await vi.advanceTimersByTimeAsync(2_000);
    await failed;
    release(guides('A'));
    await vi.advanceTimersByTimeAsync(0);
    expect(await wiki.getGuides()).toEqual(guides('A'));
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
