/**
 * Boucle d'annonces : amorçage muet, un envoi raté se retente, une source en
 * panne ou un message refusé ne bloque pas le reste.
 */
import { DiscordAPIError, type Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(process.env, {
    GUILD_ID: 'g1',
    DISCORD_TOKEN: 'jeton-de-test',
    CLIENT_ID: 'c1',
    ADMIN_USER_ID: 'a1',
    REVIEW_FORUM_ID: 'forum',
    ANNOUNCE_CHANNEL_ID: 'salon',
  });
});
const { wiki } = vi.hoisted(() => ({
  wiki: {
    fetchCoupons: vi.fn<() => Promise<unknown[]>>(),
    fetchChangelog: vi.fn<() => Promise<unknown[]>>(),
  },
}));
vi.mock('../src/wiki/client.js', () => ({ wiki }));

import { runAnnouncements } from '../src/announce/announcer.js';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';

const coupon = (code: string) => ({ code, start: '2026-12-01', end: '2027-01-31', rewards: [] });
const news = (id: string) => ({
  id,
  date: '2026-12-22',
  type: 'news',
  title: id,
  content: ['Texte'],
  href: '/changelog',
});
const refusal = (status: number) =>
  new DiscordAPIError(
    { code: 50035, message: 'Invalid Form Body' },
    50035,
    status,
    'POST',
    'u',
    {},
  );

let store: Store;
let send: ReturnType<typeof vi.fn<(m: unknown) => Promise<void>>>;

async function run(): Promise<void> {
  const channel = { isSendable: () => true, send };
  const client = { channels: { fetch: () => Promise.resolve(channel) } } as unknown as Client;
  const pass = runAnnouncements(client, store);
  // Rattrapé tout de suite : le rejet attendu arrive pendant l'avance de l'horloge.
  const outcome = pass.then(
    () => undefined,
    (e: unknown) => e,
  );
  await vi.runAllTimersAsync();
  const error = await outcome;
  if (error) throw error as Error;
}

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date('2026-12-22T12:00:00Z') });
  store = new Store(openDb(':memory:'));
  send = vi.fn<(m: unknown) => Promise<void>>().mockResolvedValue(undefined);
  wiki.fetchCoupons.mockResolvedValue([coupon('OLD1')]);
  wiki.fetchChangelog.mockResolvedValue([news('n0')]);
  await run(); // premier passage : amorçage
});
afterEach(() => {
  vi.useRealTimers();
});

describe('runAnnouncements', () => {
  it('amorçage : tout est marqué vu, rien n’est posté', async () => {
    expect(send).not.toHaveBeenCalled();
    await run();
    expect(send).not.toHaveBeenCalled();
  });

  it('nouveauté : postée une seule fois', async () => {
    wiki.fetchCoupons.mockResolvedValue([coupon('OLD1'), coupon('NEW1')]);
    await run();
    await run();
    expect(send).toHaveBeenCalledOnce();
  });

  it('envoi raté (Discord en panne) : pas marqué, retenté au passage suivant', async () => {
    wiki.fetchCoupons.mockResolvedValue([coupon('NEW1')]);
    send.mockRejectedValueOnce(refusal(503));
    await expect(run()).rejects.toThrow();
    expect(store.announcedKeys('coupon').has('NEW1')).toBe(false);
    await run();
    expect(send).toHaveBeenCalledTimes(2);
    expect(store.announcedKeys('coupon').has('NEW1')).toBe(true);
  });

  it('contenu refusé (400) : abandonné, les suivantes partent', async () => {
    wiki.fetchCoupons.mockResolvedValue([coupon('BAD1'), coupon('NEW1')]);
    wiki.fetchChangelog.mockResolvedValue([news('n1')]);
    send.mockRejectedValueOnce(refusal(400));
    await run();
    await run();
    expect(send).toHaveBeenCalledTimes(3);
    expect(store.announcedKeys('news').has('n1')).toBe(true);
  });

  it('envoi répété : même identifiant, que Discord doit reconnaître', async () => {
    wiki.fetchCoupons.mockResolvedValue([coupon('NEW1'), coupon('NEW2')]);
    send.mockRejectedValueOnce(new Error('pas de réponse'));
    await expect(run()).rejects.toThrow();
    await run();
    const sent = send.mock.calls.map(([m]) => m as { nonce: string; enforceNonce: boolean });
    expect(sent).toHaveLength(3);
    expect(sent.every((m) => m.enforceNonce && m.nonce.length <= 25)).toBe(true);
    expect(sent[1]!.nonce).toBe(sent[0]!.nonce);
    expect(sent[2]!.nonce).not.toBe(sent[0]!.nonce);
  });

  it('nouvelle trop ancienne : jamais postée, dite une seule fois au journal', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    wiki.fetchChangelog.mockResolvedValue([news('n0'), { ...news('tard'), date: '2026-12-19' }]);
    await run();
    await run();
    expect(send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(store.announcedKeys('news').size).toBe(1);
    warn.mockRestore();
  });

  it('une route du site en panne n’arrête pas l’autre', async () => {
    wiki.fetchCoupons.mockRejectedValue(new Error('HTTP 500'));
    wiki.fetchChangelog.mockResolvedValue([news('n1')]);
    await run();
    expect(send).toHaveBeenCalledOnce();
  });

  it('date de la dernière vérification : posée seulement quand les deux routes ont été lues', async () => {
    const date = () => store.getMeta('lastAnnounceCheck');
    const before = date();
    expect(before).toBeDefined();
    vi.setSystemTime(new Date('2026-12-22T13:00:00Z'));
    wiki.fetchCoupons.mockRejectedValueOnce(new Error('HTTP 500'));
    await run();
    expect(date()).toBe(before);
    await run();
    expect(date()).not.toBe(before);
  });
});
