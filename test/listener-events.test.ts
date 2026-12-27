/**
 * Événements du gateway passés à un vrai client discord.js, hors ligne : un fil
 * archivé absent du cache n'y émet ni suppression ni réaction, l'index doit
 * suivre quand même. Seuls les appels REST sont simulés.
 */
import { Client, GatewayIntentBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(process.env, {
    GUILD_ID: '100',
    DISCORD_TOKEN: 'jeton-de-test',
    CLIENT_ID: '9',
    ADMIN_USER_ID: '1',
    REVIEW_FORUM_ID: '5',
    REVIEW_ROLE_IDS: '77',
  });
});

import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { REVIEW_PARTIALS, attachReviewListeners } from '../src/reviews/listener.js';

const THREAD = {
  id: '60',
  type: 11,
  guild_id: '100',
  parent_id: '5',
  name: 'Dahlia',
  member: { id: '60', user_id: '9', join_timestamp: '2026-07-01T00:00:00Z', flags: 0 },
  thread_metadata: { archived: true, archive_timestamp: '2026-07-01T00:00:00Z' },
};
/** Un message tel que l'API REST le rend. Id daté de 2026 ; auteur, d'avant 2016. */
const rest = (content: string, reactions: unknown[] = []) => ({
  id: '1500000000000000000',
  channel_id: '60',
  type: 0,
  content,
  author: { id: '100000000000000000', username: 'u1', discriminator: '0', avatar: null },
  attachments: [],
  embeds: [],
  mentions: [],
  mention_roles: [],
  timestamp: '2026-07-02T00:00:00Z',
  reactions,
});
const ID = rest('').id;

let client: Client;
let store: Store;
let message: ReturnType<typeof rest>;
let puts: string[];
let eraseRejected: () => Promise<void>;

/** Ce que fait le WebSocketManager : l'événement brut, puis le traitement. */
function gateway(t: string, d: Record<string, unknown>): void {
  const packet = { op: 0, s: 1, t, d: { guild_id: '100', ...d } };
  client.emit('raw', packet, 0);
  const ws = client.ws as unknown as { handlePacket(p: unknown, shard: unknown): void };
  ws.handlePacket(packet, { id: 0, status: 0 });
}
const settle = () => new Promise((r) => setTimeout(r, 20));

function indexReview(): void {
  store.addReview({
    messageId: ID,
    threadId: '60',
    characterId: '1',
    slug: 'dahlia',
    userId: '100000000000000000',
    username: 'u1',
    displayName: 'u1',
    avatar: null,
    rating: 4,
    text: 'Avis.',
    createdAt: '2026-07-02T00:00:00.000Z',
  });
}

beforeEach(() => {
  client = new Client({
    intents: [GatewayIntentBits.Guilds],
    partials: REVIEW_PARTIALS,
  });
  const internals = client as unknown as {
    user: unknown;
    users: { _add(d: unknown): unknown };
    guilds: { _add(d: unknown): unknown };
    channels: { _add(d: unknown, g: unknown): unknown };
    ws: { status: number };
  };
  internals.user = internals.users._add({ id: '9', username: 'bot', bot: true });
  internals.ws.status = 0; // Ready : sinon les paquets sont mis en attente
  const guild = internals.guilds._add({
    id: '100',
    name: 'g',
    roles: [{ id: '77', name: 'membre', permissions: '0' }],
  });
  internals.channels._add({ id: '5', type: 15, guild_id: '100', available_tags: [] }, guild);

  message = rest('4/5\nAvis.');
  puts = [];
  vi.spyOn(client.rest, 'get').mockImplementation((route) =>
    Promise.resolve(route.includes('/messages/') ? message : THREAD),
  );
  vi.spyOn(client.rest, 'put').mockImplementation((route) => {
    puts.push(decodeURIComponent(route));
    return Promise.resolve(undefined);
  });

  store = new Store(openDb(':memory:'));
  store.registerThread('60', '1', 'dahlia');
  eraseRejected = attachReviewListeners(client, store);
});

describe('fil archivé absent du cache', () => {
  it('message supprimé : la review sort de l’index', () => {
    indexReview();
    gateway('MESSAGE_DELETE', { id: ID, channel_id: '60' });
    expect(store.countReviews()).toBe(0);
  });

  it('purge : toutes les reviews visées sortent', () => {
    indexReview();
    gateway('MESSAGE_DELETE_BULK', { ids: ['1', ID], channel_id: '60' });
    expect(store.countReviews()).toBe(0);
  });

  it('post supprimé : il sort avec ses reviews', () => {
    indexReview();
    gateway('THREAD_DELETE', { id: '60', parent_id: '5', type: 11 });
    expect(store.countThreads()).toBe(0);
    expect(store.countReviews()).toBe(0);
  });

  it('vote : le score est relu sur Discord', async () => {
    indexReview();
    message = rest('4/5\nAvis.', [
      { emoji: { id: null, name: '👍' }, count: 3, me: true },
      { emoji: { id: null, name: '👎' }, count: 1, me: true },
    ]);
    gateway('MESSAGE_REACTION_ADD', {
      user_id: '8',
      message_id: ID,
      channel_id: '60',
      emoji: { id: null, name: '👍' },
    });
    await settle();
    expect(store.reviewsFor('1')[0]!.score).toBe(2);
  });

  it('édition : la note suit', async () => {
    indexReview();
    message = rest('2/5\nMoyen.');
    gateway('MESSAGE_UPDATE', { ...message });
    await settle();
    expect(store.reviewsFor('1')[0]).toMatchObject({ rating: 2, text: 'Moyen.' });
  });

  it('review postée : déposée avec les rôles de l’événement, puis ses réactions', async () => {
    gateway('MESSAGE_CREATE', { ...message, member: { roles: ['77'] } });
    await settle();
    expect(store.reviewsFor('1').map((r) => r.id)).toEqual([ID]);
    expect(puts.map((p) => p.split('/reactions/')[1])).toEqual(['✅/@me', '👍/@me', '👎/@me']);
  });
});

describe('fil en cache : chaque événement compte une seule fois', () => {
  beforeEach(async () => {
    await client.channels.fetch('60');
    indexReview();
  });

  const vote = { user_id: '8', message_id: ID, channel_id: '60', emoji: { id: null, name: '👍' } };

  it('un vote ajoute 1, sans relire Discord', async () => {
    const get = vi.spyOn(client.rest, 'get').mockClear();
    gateway('MESSAGE_REACTION_ADD', { ...vote, member: { user: { id: '8', username: 'u8' } } });
    await settle();
    expect(store.reviewsFor('1')[0]!.score).toBe(1);
    expect(get).not.toHaveBeenCalled();
  });

  it('vote retiré par un membre absent du cache : compté aussi', () => {
    store.setScore(ID, 3);
    gateway('MESSAGE_REACTION_REMOVE', vote);
    expect(store.reviewsFor('1')[0]!.score).toBe(2);
  });

  it('message supprimé, puis post supprimé', () => {
    gateway('MESSAGE_DELETE', { id: ID, channel_id: '60' });
    expect(store.countReviews()).toBe(0);
    gateway('THREAD_DELETE', { id: '60', parent_id: '5', type: 11 });
    expect(store.countThreads()).toBe(0);
  });
});

describe('erreurs et messages automatiques', () => {
  it.each([
    ['post renommé', 4],
    ['message épinglé', 6],
  ])('%s : aucune réponse', async (_, type) => {
    const post = vi.spyOn(client.rest, 'post').mockResolvedValue(rest(''));
    await client.channels.fetch('60');
    gateway('MESSAGE_CREATE', { ...rest('4/5 nom'), type, member: { roles: ['77'] } });
    await settle();
    expect(post).not.toHaveBeenCalled();
  });

  it('base en erreur : journalisée, l’événement ne lance rien', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await client.channels.fetch('60');
    indexReview();
    const fail = () => {
      throw new Error('disque plein');
    };
    const spies = (
      ['applyVote', 'setScore', 'updateReviewContent', 'removeReviewsByMessages'] as const
    ).map((m) => vi.spyOn(store, m).mockImplementation(fail));
    const vote = {
      user_id: '8',
      message_id: ID,
      channel_id: '60',
      emoji: { id: null, name: '👍' },
    };
    gateway('MESSAGE_REACTION_REMOVE', vote);
    gateway('MESSAGE_REACTION_REMOVE_ALL', { message_id: ID, channel_id: '60' });
    gateway('MESSAGE_UPDATE', { ...rest('2/5\nMoyen.') });
    gateway('MESSAGE_DELETE', { id: ID, channel_id: '60' });
    await settle();
    for (const spy of spies) expect(spy).toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(4);
    error.mockRestore();
  });
});

describe('message refusé', () => {
  it('arrêt du bot dans la minute : effacé tout de suite, une seule fois', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(client.rest, 'post').mockResolvedValue({
        ...rest('raison'),
        id: '1500000000000000001',
      });
      const del = vi.spyOn(client.rest, 'delete').mockResolvedValue(undefined);
      message = rest('4/5 un long avis sur la même ligne');
      gateway('MESSAGE_CREATE', { ...message, member: { roles: ['77'] } });
      await vi.advanceTimersByTimeAsync(10_000);
      await eraseRejected();
      expect(del).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(del).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reste une minute avec la raison, le temps de copier son texte', async () => {
    vi.useFakeTimers();
    try {
      const post = vi
        .spyOn(client.rest, 'post')
        .mockResolvedValue({ ...rest('raison'), id: '1500000000000000001' });
      const del = vi.spyOn(client.rest, 'delete').mockResolvedValue(undefined);
      message = rest('4/5 un long avis sur la même ligne');
      gateway('MESSAGE_CREATE', { ...message, member: { roles: ['77'] } });
      await vi.advanceTimersByTimeAsync(59_000);
      expect(post).toHaveBeenCalledOnce();
      expect(del).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(del).toHaveBeenCalledTimes(2);
      expect(store.countReviews()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('message refusé, puis modifié dans la minute', () => {
  const REPLY = '1500000000000000001';
  const bad = '4/5 un long avis sur la même ligne';
  const good = '4/5\nUn long avis.';
  let del: { mock: { calls: unknown[][] } };
  const deleted = () => del.mock.calls.map(([route]) => String(route).split('/').at(-1));
  const send = (t: string, content: string, roles = ['77']) => {
    message = rest(content);
    gateway(t, { ...message, member: { roles } });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(client.rest, 'post').mockResolvedValue({ ...rest('raison'), id: REPLY });
    del = vi.spyOn(client.rest, 'delete').mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('corrigé : review déposée, votes amorcés, seule la réponse est effacée', async () => {
    send('MESSAGE_CREATE', bad);
    await vi.advanceTimersByTimeAsync(30_000);
    send('MESSAGE_UPDATE', good);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.countReviews()).toBe(1);
    expect(puts).toHaveLength(3);
    expect(deleted()).toEqual([REPLY]);
  });

  it('corrigé avant que la réponse du bot soit partie : même résultat', async () => {
    await client.channels.fetch('60');
    send('MESSAGE_CREATE', bad);
    send('MESSAGE_UPDATE', good);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(store.countReviews()).toBe(1);
    expect(deleted()).toEqual([REPLY]);
  });

  it.each([
    ['toujours mal écrit', '3/5 encore sur une ligne', ['77']],
    ['auteur sans le rôle requis', good, []],
  ])('%s : les deux messages partent à l’heure prévue', async (_, content, roles) => {
    send('MESSAGE_CREATE', bad, roles);
    await vi.advanceTimersByTimeAsync(30_000);
    send('MESSAGE_UPDATE', content, roles);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(store.countReviews()).toBe(0);
    expect(deleted().sort()).toEqual([ID, REPLY]);
  });
});

describe('review modifiée qui n’est plus au format', () => {
  it.each([
    ['fil en cache', true],
    ['fil hors cache', false],
  ])('%s : retirée, auteur prévenu, seule la réponse est effacée', async (_, cached) => {
    if (cached) await client.channels.fetch('60');
    indexReview();
    vi.useFakeTimers();
    try {
      const reply = { ...rest('raison'), id: '1500000000000000001' };
      const post = vi.spyOn(client.rest, 'post').mockResolvedValue(reply);
      const del = vi.spyOn(client.rest, 'delete').mockResolvedValue(undefined);
      message = rest('Je change d’avis.');
      gateway('MESSAGE_UPDATE', { ...message });
      gateway('MESSAGE_UPDATE', { ...message });
      await vi.advanceTimersByTimeAsync(59_000);
      expect(store.countReviews()).toBe(0);
      expect(post).toHaveBeenCalledOnce();
      expect(JSON.stringify(post.mock.calls[0])).toContain('no longer matches the format');
      expect(del).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(del.mock.calls.map(([route]) => route.split('/').at(-1))).toEqual([reply.id]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('review encore au format, ou message ordinaire : aucune réponse', async () => {
    await client.channels.fetch('60');
    const post = vi.spyOn(client.rest, 'post').mockResolvedValue(rest(''));
    gateway('MESSAGE_UPDATE', { ...rest('bavardage') });
    indexReview();
    gateway('MESSAGE_UPDATE', { ...rest('2/5\nMoyen.') });
    await settle();
    expect(store.reviewsFor('1')[0]!.rating).toBe(2);
    expect(post).not.toHaveBeenCalled();
  });
});
