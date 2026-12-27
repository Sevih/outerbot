/**
 * Resync sur un faux forum (aucun appel à Discord ni au site) : il reconstruit
 * le même index que le direct, et ne se croise pas avec le forum-sync. Forum-sync
 * et resync remplissent les ids d'abord : ni la migration v3 ni un renommage
 * ne créent de post en double.
 */
import { ChannelType, Collection, DiscordAPIError, type Client } from 'discord.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(process.env, {
    GUILD_ID: 'g1',
    DISCORD_TOKEN: 'jeton-de-test',
    CLIENT_ID: 'c1',
    ADMIN_USER_ID: 'a1',
    REVIEW_FORUM_ID: 'forum',
    REVIEW_MIN_AGE_DAYS: '30',
    REVIEW_ROLE_IDS: '',
  });
});

const { getCharacters } = vi.hoisted(() => ({
  getCharacters: vi.fn<(force?: boolean) => Promise<WikiCharacter[]>>(),
}));
vi.mock('../src/wiki/client.js', () => ({ wiki: { getCharacters } }));

import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { resyncFromDiscord } from '../src/reviews/resync.js';
import { syncForumPosts } from '../src/reviews/forum-sync.js';
import { tryAddReview } from '../src/reviews/listener.js';
import { noteThreadActivity } from '../src/reviews/thread-activity.js';
import type { WikiCharacter } from '../src/wiki/client.js';

const DAHLIA: WikiCharacter = {
  slug: 'dahlia',
  name: 'Dahlia',
  element: 'fire',
  class: 'striker',
  rarity: 3,
  id: '1',
};
const OLD_ACCOUNT = Date.UTC(2020, 0, 1);

/** Un message tel que l'API REST le rend (sans membre). */
function msg(
  id: string,
  userId: string,
  content: string,
  createdAt: string,
  reactions: [string, { count: number; me: boolean }][] = [],
) {
  const date = new Date(createdAt);
  return {
    id,
    content,
    member: null,
    createdAt: date,
    createdTimestamp: date.getTime(),
    author: {
      id: userId,
      bot: false,
      createdTimestamp: OLD_ACCOUNT,
      username: userId,
      displayName: userId,
      avatar: null,
    },
    reactions: { cache: new Map(reactions) },
  };
}

/** Faux client : un forum, un fil, ses messages du plus récent au plus ancien. */
function fakeClient(messages: ReturnType<typeof msg>[], threadName = 'Dahlia') {
  const thread = {
    id: 't1',
    name: threadName,
    messages: {
      fetch: () => Promise.resolve(new Collection(messages.map((m) => [m.id, m]))),
    },
  };
  const forum = {
    type: ChannelType.GuildForum,
    threads: {
      fetch: () => Promise.resolve({ threads: new Collection([[thread.id, thread]]) }),
      fetchArchived: () => Promise.resolve({ threads: new Collection(), hasMore: false }),
    },
  };
  const fetchChannel = vi.fn<(id: string) => Promise<unknown>>(() => Promise.resolve(forum));
  return { client: { channels: { fetch: fetchChannel } } as unknown as Client, fetchChannel };
}

let store: Store;

beforeEach(() => {
  store = new Store(openDb(':memory:'));
  store.registerThread('t1', '1', 'dahlia');
  getCharacters.mockReset();
  getCharacters.mockResolvedValue([DAHLIA]);
});

describe('resyncFromDiscord — même index que le direct', () => {
  it('doublons d’un membre : garde la plus ancienne review, comme le direct', async () => {
    const { client } = fakeClient([
      msg('m3', 'u1', '2/5\nTroisième avis.', '2026-07-03T00:00:00Z'),
      msg('m2', 'u2', '5/5\nAutre membre.', '2026-07-02T00:00:00Z'),
      msg('m1', 'u1', '4/5\nPremier avis.', '2026-07-01T00:00:00Z'),
    ]);
    const report = await resyncFromDiscord(client, store);
    expect(report.reviews).toBe(2);
    const byUser = Object.fromEntries(store.reviewsFor('1').map((r) => [r.userId, r]));
    expect(byUser.u1).toMatchObject({ id: 'm1', rating: 4, text: 'Premier avis.' });
    expect(byUser.u2).toMatchObject({ id: 'm2' });
  });

  it('un message plus ancien mais hors format ne prend pas la place', async () => {
    const { client } = fakeClient([
      msg('m2', 'u1', '3/5\nAu format.', '2026-07-02T00:00:00Z'),
      msg('m1', 'u1', 'bonjour', '2026-07-01T00:00:00Z'),
    ]);
    await resyncFromDiscord(client, store);
    expect(store.reviewsFor('1').map((r) => r.id)).toEqual(['m2']);
  });

  it('score : la réaction du bot n’est retirée que si elle est là', async () => {
    const { client } = fakeClient([
      // Amorce posée : 3 👍 dont le bot, 1 👎 (le bot seul).
      msg('m1', 'u1', '4/5\nAmorce posée.', '2026-07-01T00:00:00Z', [
        ['👍', { count: 3, me: true }],
        ['👎', { count: 1, me: true }],
      ]),
      // Amorce ratée : 2 👍 de membres, pas de 👎.
      msg('m2', 'u2', '4/5\nAmorce ratée.', '2026-07-02T00:00:00Z', [
        ['👍', { count: 2, me: false }],
      ]),
    ]);
    await resyncFromDiscord(client, store);
    const score = Object.fromEntries(store.reviewsFor('1').map((r) => [r.id, r.score]));
    expect(score).toEqual({ m1: 2, m2: 2 });
  });
});

describe('resync et forum-sync passent l’un après l’autre', () => {
  it('un resync lancé pendant un forum-sync attend sa fin', async () => {
    const { client, fetchChannel } = fakeClient([]);
    let release!: (c: WikiCharacter[]) => void;
    getCharacters.mockImplementationOnce(() => new Promise((r) => (release = r)));

    const sync = syncForumPosts(client, store, true);
    const resync = resyncFromDiscord(client, store);
    await new Promise((r) => setTimeout(r, 0));
    expect(getCharacters).toHaveBeenCalledOnce(); // le forum-sync seul
    expect(fetchChannel).not.toHaveBeenCalled(); // le resync n'a pas commencé

    release([DAHLIA]); // dahlia a son post : rien à créer
    await sync;
    await resync;
    expect(fetchChannel).toHaveBeenCalledOnce();
    expect(store.knownCharacterIds()).toEqual(new Set(['1']));
  });
});

/** Une review de dahlia (t1) telle que l'index la porte. */
function indexedReview(characterId: string | null, slug: string) {
  return {
    messageId: 'm1',
    threadId: 't1',
    characterId,
    slug,
    userId: 'u1',
    username: 'u1',
    displayName: 'u1',
    avatar: null,
    rating: 4,
    text: 'Avis.',
    createdAt: '2026-07-01T00:00:00.000Z',
  };
}

describe('id du perso : migration v3 et renommage', () => {
  it('juste après la migration, avant tout remplissage : aucun post créé', async () => {
    // L'état d'une base v2 migrée : toutes les lignes sans id.
    store.replaceAll(
      [{ threadId: 't1', characterId: null, slug: 'dahlia' }],
      [indexedReview(null, 'dahlia')],
    );
    expect(store.knownCharacterIds()).toEqual(new Set());
    const { client, fetchChannel } = fakeClient([]);

    const report = await syncForumPosts(client, store, true);
    expect(report.created).toEqual([]);
    expect(fetchChannel).not.toHaveBeenCalled(); // forum jamais ouvert : rien à créer
    expect(store.knownCharacterIds()).toEqual(new Set(['1']));
    expect(store.reviewsFor('1').map((r) => r.id)).toEqual(['m1']);
  });

  it('perso renommé (même id) : reviews, post et lien de build gardés', async () => {
    store.addReview(indexedReview('1', 'dahlia'));
    store.setBuildThread('1', 'dahlia', '111');
    getCharacters.mockResolvedValue([{ ...DAHLIA, slug: 'dahlia-prime', name: 'Dahlia Prime' }]);
    const { client, fetchChannel } = fakeClient(
      [msg('m1', 'u1', '4/5\nAvis.', '2026-07-01T00:00:00Z')],
      'Dahlia', // le post garde l'ancien nom
    );

    // Le post est introuvable ici : rien n'est réécrit, et rien n'est créé.
    fetchChannel.mockResolvedValueOnce(null);
    await syncForumPosts(client, store, true);
    expect(fetchChannel.mock.calls).toEqual([['t1']]);
    expect(store.reviewsFor('1').map((r) => r.id)).toEqual(['m1']);
    expect(store.buildThread('1')).toEqual({ threadId: '111', infoThreadId: null });

    // Le resync relie le post par l'id de la base (pas par son nom, périmé) et
    // réécrit le slug courant.
    const report = await resyncFromDiscord(client, store);
    expect(report.unresolved).toEqual([]);
    expect(store.characterForThread('t1')).toEqual({ characterId: '1', slug: 'dahlia-prime' });
    expect(Object.keys(store.summary())).toEqual(['dahlia-prime']);
    expect(store.reviewsFor('1').map((r) => r.id)).toEqual(['m1']);
  });

  it('ancien post d’un slug périmé, au nom d’un perso qui a son post : gardé sans id', async () => {
    store.registerThread('t2', null, 'dahlia-2');
    const thread = (id: string) => ({
      id,
      name: 'Dahlia',
      messages: { fetch: () => Promise.resolve(new Collection()) },
    });
    const forum = {
      type: ChannelType.GuildForum,
      threads: {
        fetch: () =>
          Promise.resolve({
            threads: new Collection([
              ['t1', thread('t1')],
              ['t2', thread('t2')],
            ]),
          }),
        fetchArchived: () => Promise.resolve({ threads: new Collection(), hasMore: false }),
      },
    };
    const client = {
      channels: { fetch: () => Promise.resolve(forum) },
    } as unknown as Client;

    const report = await resyncFromDiscord(client, store);
    expect(report.unresolved).toEqual([]);
    expect(store.characterForThread('t1')).toEqual({ characterId: '1', slug: 'dahlia' });
    expect(store.characterForThread('t2')).toBeUndefined();
    expect(store.unresolvedSlugs()).toEqual(['dahlia-2']);
  });

  it('resync sur une base pas encore remplie : ids posés d’abord', async () => {
    store.registerThread('t1', null, 'dahlia');
    const { client } = fakeClient([msg('m1', 'u1', '4/5\nAvis.', '2026-07-01T00:00:00Z')], 'Autre');
    const report = await resyncFromDiscord(client, store);
    expect(report.unresolved).toEqual([]);
    expect(store.characterForThread('t1')).toEqual({ characterId: '1', slug: 'dahlia' });
    expect(store.reviewsFor('1').map((r) => r.id)).toEqual(['m1']);
  });
});

/** Faux client à plusieurs fils ; `fetch` rend une page de messages ou lève. */
function forumClient(
  threads: { id: string; name: string; archived?: boolean; fetch?: () => Promise<unknown> }[],
  create = vi.fn(),
) {
  const all = threads.map(({ id, name, archived, fetch }) => ({
    id,
    name,
    archived,
    messages: { fetch: fetch ?? (() => Promise.resolve(new Collection())) },
  }));
  const forum = {
    id: 'forum',
    type: ChannelType.GuildForum,
    availableTags: [],
    threads: {
      create,
      fetch: () => Promise.resolve({ threads: new Collection(all.map((t) => [t.id, t])) }),
      fetchArchived: () => Promise.resolve({ threads: new Collection(), hasMore: false }),
    },
  };
  return { channels: { fetch: () => Promise.resolve(forum) } } as unknown as Client;
}

describe('resync : un fil mal lu ne fait perdre aucune review', () => {
  it('lecture interrompue : l’index garde ses reviews, plus ce qui a été lu', async () => {
    store.addReview(indexedReview('1', 'dahlia')); // m1, de u1 : jamais relue ici
    // Première page pleine (100 messages), la seconde échoue.
    const page = Array.from({ length: 100 }, (_, i) =>
      i === 0
        ? msg('n0', 'u2', '5/5\nNouvel avis.', '2026-07-05T00:00:00Z')
        : msg(`n${i}`, `x${i}`, 'bavardage', '2026-07-04T00:00:00Z'),
    );
    const fetch = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(new Collection(page.map((m) => [m.id, m])))
      .mockRejectedValueOnce(new Error('Discord 503'));

    const report = await resyncFromDiscord(
      forumClient([{ id: 't1', name: 'Dahlia', fetch }]),
      store,
    );
    expect(report.incomplete).toEqual(['Dahlia']);
    expect(
      store
        .reviewsFor('1')
        .map((r) => r.id)
        .sort(),
    ).toEqual(['m1', 'n0']);
  });

  it('lecture complète : une review effacée sur Discord sort bien de l’index', async () => {
    store.addReview(indexedReview('1', 'dahlia'));
    const fetch = () => Promise.resolve(page(msg('m0', 'bot', 'Accueil', '2026-06-01T00:00:00Z')));
    const report = await resyncFromDiscord(
      forumClient([{ id: 't1', name: 'Dahlia', fetch }]),
      store,
    );
    expect(report.incomplete).toEqual([]);
    expect(store.reviewsFor('1')).toEqual([]);
  });
});

const page = (...messages: ReturnType<typeof msg>[]) =>
  new Collection(messages.map((m) => [m.id, m]));
const unknownChannel = () =>
  new DiscordAPIError({ code: 10003, message: 'Unknown Channel' }, 10003, 404, 'GET', 'u', {});

describe('resync : ce qui arrive pendant le scan n’est pas écrasé', () => {
  const OLD = msg('m1', 'u1', '4/5\nAvis.', '2026-07-01T00:00:00Z');
  const SNOW: WikiCharacter = { ...DAHLIA, id: '2', slug: 'snow', name: 'Snow' };

  /** t1 est lu, puis `during` a lieu pendant la lecture de t2, puis t1 est relu. */
  async function resyncWhile(during: () => void, reread: () => Promise<unknown>) {
    getCharacters.mockResolvedValue([DAHLIA, SNOW]);
    store.registerThread('t2', '2', 'snow');
    store.addReview(indexedReview('1', 'dahlia'));
    const first = vi.fn(reread).mockResolvedValueOnce(page(OLD));
    const client = forumClient([
      { id: 't1', name: 'Dahlia', fetch: first },
      {
        id: 't2',
        name: 'Snow',
        fetch: () => {
          during();
          return Promise.resolve(page());
        },
      },
    ]);
    const report = await resyncFromDiscord(client, store);
    return { report, reads: first.mock.calls.length };
  }

  it('review postée, puis vote : le fil est relu', async () => {
    const NEW = msg('m2', 'u2', '5/5\nNouveau.', '2026-07-02T00:00:00Z', [
      ['👍', { count: 2, me: true }],
    ]);
    const { reads } = await resyncWhile(
      () => noteThreadActivity('t1'),
      () => Promise.resolve(page(NEW, OLD)),
    );
    expect(reads).toBe(2);
    expect(store.reviewsFor('1').map((r) => [r.id, r.score])).toEqual([
      ['m2', 1],
      ['m1', 0],
    ]);
  });

  it('post supprimé pendant le scan : il ne revient pas', async () => {
    const { report } = await resyncWhile(
      () => {
        store.removeThread('t1');
        noteThreadActivity('t1');
      },
      () => Promise.reject(unknownChannel()),
    );
    expect(report.threads).toBe(1);
    expect(store.allThreads().map((t) => t.threadId)).toEqual(['t2']);
    expect(store.countReviews()).toBe(0);
  });

  it('fil sans cesse touché : après cinq relectures, l’index en direct l’emporte', async () => {
    const { reads } = await resyncWhile(
      () => {
        store.removeReviewByMessage('m1');
        noteThreadActivity('t1');
      },
      () => {
        noteThreadActivity('t1');
        return Promise.resolve(page(OLD));
      },
    );
    expect(reads).toBe(6);
    expect(store.reviewsFor('1')).toEqual([]);
  });
});

describe('resync : un post connu absent de la liste du forum', () => {
  /** Forum sans aucun fil listé ; `byId` répond pour t1. */
  const emptyForum = (byId: () => Promise<unknown>) => {
    const listing = forumClient([]);
    const fetch = (id: string) => (id === 't1' ? byId() : listing.channels.fetch(id));
    return { channels: { fetch } } as unknown as Client;
  };

  it('encore là quand on le demande par son id : lu et gardé', async () => {
    const thread = {
      id: 't1',
      name: 'Dahlia',
      isThread: () => true,
      parentId: 'forum',
      messages: {
        fetch: () => Promise.resolve(page(msg('m1', 'u1', '4/5\nAvis.', '2026-07-01T00:00:00Z'))),
      },
    };
    await resyncFromDiscord(
      emptyForum(() => Promise.resolve(thread)),
      store,
    );
    expect(store.reviewsFor('1').map((r) => r.id)).toEqual(['m1']);
  });

  it('inconnu de Discord : il sort de l’index', async () => {
    await resyncFromDiscord(
      emptyForum(() => Promise.reject(unknownChannel())),
      store,
    );
    expect(store.countThreads()).toBe(0);
  });

  it('Discord en panne : rien n’est écrit', async () => {
    store.addReview(indexedReview('1', 'dahlia'));
    const run = resyncFromDiscord(
      emptyForum(() => Promise.reject(new Error('503'))),
      store,
    );
    await expect(run).rejects.toThrow('503');
    expect(store.countReviews()).toBe(1);
  });
});

describe('rattrapage automatique', () => {
  const YOUNG = Date.now();
  /** Un message dont l'auteur ne passe pas le garde-fou (compte trop récent). */
  const refusedMsg = (...args: Parameters<typeof msg>) => {
    const m = msg(...args);
    m.author.createdTimestamp = YOUNG;
    return m;
  };
  const run = (messages: unknown[], catchUp = true, archived = false) => {
    const client = forumClient([
      {
        id: 't1',
        name: 'Dahlia',
        archived,
        fetch: () => Promise.resolve(page(...(messages as ReturnType<typeof msg>[]))),
      },
    ]);
    return resyncFromDiscord(client, store, { catchUp });
  };
  const ids = () => store.reviewsFor('1').map((r) => r.id);

  it('review postée pendant l’arrêt : indexée, avec les réactions qui manquent', async () => {
    const react = vi.fn().mockResolvedValue(undefined);
    const posted = msg('m2', 'u2', '5/5\nPendant l’arrêt.', '2026-07-02T00:00:00Z', [
      ['👍', { count: 1, me: true }],
    ]);
    await run([Object.assign(posted, { react })]);
    expect(ids()).toEqual(['m2']);
    expect(react.mock.calls.flat()).toEqual(['✅', '👎']);
  });

  it('fil archivé, ou review déjà connue : aucune réaction', async () => {
    const react = vi.fn().mockResolvedValue(undefined);
    const posted = () =>
      Object.assign(msg('m2', 'u2', '5/5\nAvis.', '2026-07-02T00:00:00Z'), { react });
    await run([posted()], true, true);
    await run([posted()]);
    expect(ids()).toEqual(['m2']);
    expect(react).not.toHaveBeenCalled();
  });

  it('review déjà admise : gardée même si son auteur ne passe plus le garde-fou', async () => {
    store.addReview(indexedReview('1', 'dahlia'));
    const old = () => refusedMsg('m1', 'u1', '4/5\nAvis.', '2026-07-01T00:00:00Z');
    const fresh = () => refusedMsg('m2', 'u2', '5/5\nRefusé.', '2026-07-02T00:00:00Z');
    expect((await run([fresh(), old()])).refused).toBe(1);
    expect(ids()).toEqual(['m1']);
    // `/admin resync` réapplique la règle à tout, comme avant.
    expect((await run([fresh(), old()], false)).refused).toBe(2);
    expect(ids()).toEqual([]);
  });

  it('un message plus ancien, jamais admis, ne prend pas la place de la review', async () => {
    store.addReview(indexedReview('1', 'dahlia'));
    await run([
      msg('m1', 'u1', '4/5\nAvis.', '2026-07-01T00:00:00Z'),
      msg('m0', 'u1', '1/5\nPlus ancien.', '2026-06-01T00:00:00Z'),
    ]);
    expect(ids()).toEqual(['m1']);
  });

  it('review effacée pendant l’arrêt : elle sort de l’index', async () => {
    store.addReview(indexedReview('1', 'dahlia'));
    await run([msg('m0', 'x', 'Accueil', '2026-06-01T00:00:00Z')]);
    expect(ids()).toEqual([]);
  });

  it('historique illisible (aucun message rendu) : l’index n’est pas vidé', async () => {
    store.addReview(indexedReview('1', 'dahlia'));
    expect((await run([])).incomplete).toEqual(['Dahlia']);
    expect(ids()).toEqual(['m1']);
  });
});

describe('resync : deux posts au nom d’un même perso', () => {
  it('garde le post connu de la base et signale l’autre', async () => {
    const client = forumClient([
      { id: 't0', name: 'Dahlia' }, // plus ancien, mais inconnu de la base
      { id: 't1', name: 'Dahlia' },
    ]);
    const report = await resyncFromDiscord(client, store);
    expect(report.unresolved).toEqual(['Dahlia (doublon)']);
    expect(store.allThreads().map((t) => t.threadId)).toEqual(['t1']);
  });

  it('base vide : garde le plus ancien', async () => {
    store = new Store(openDb(':memory:'));
    const client = forumClient([
      { id: '1000', name: 'Dahlia' },
      { id: '999', name: 'Dahlia' },
    ]);
    const report = await resyncFromDiscord(client, store);
    expect(report.threads).toBe(1);
    expect(store.allThreads().map((t) => t.threadId)).toEqual(['999']);
  });
});

describe('forum-sync : un slug repris ne crée pas de post en double', () => {
  const NEWCOMER: WikiCharacter = { ...DAHLIA, id: '2', name: 'Nouvelle Dahlia' };

  /** Un passage sans attendre le vrai délai entre deux créations de posts. */
  async function syncNow(create: Parameters<typeof forumClient>[1]) {
    vi.useFakeTimers();
    try {
      const run = syncForumPosts(forumClient([], create), store, true);
      await vi.runAllTimersAsync();
      return await run;
    } finally {
      vi.useRealTimers();
    }
  }

  it('slug libéré par un renommage : l’ancien perso suit, le nouveau reçoit son post', async () => {
    store.setBuildThread('1', 'dahlia', '111');
    getCharacters.mockResolvedValue([{ ...DAHLIA, slug: 'dahlia-prime' }, NEWCOMER]);
    const create = vi.fn().mockResolvedValue({ id: 't2' });
    const report = await syncNow(create);
    expect(report).toMatchObject({ created: ['dahlia'], failed: [] });
    expect(store.characterForThread('t1')).toEqual({ characterId: '1', slug: 'dahlia-prime' });
    expect(store.characterForThread('t2')).toEqual({ characterId: '2', slug: 'dahlia' });
    // Le lien de build du nouveau ne heurte plus l'ancien slug.
    store.setBuildThread('2', 'dahlia', '222');
    expect(store.buildThread('1')?.threadId).toBe('111');
  });

  it('slug encore tenu par un perso que le site ne sert plus : rien n’est créé', async () => {
    getCharacters.mockResolvedValue([NEWCOMER]);
    const create = vi.fn();
    const report = await syncNow(create);
    expect(report).toMatchObject({ created: [], failed: ['dahlia'] });
    expect(create).not.toHaveBeenCalled();
  });

  it('enregistrement refusé par la base : le post créé est supprimé', async () => {
    getCharacters.mockResolvedValue([DAHLIA, { ...NEWCOMER, slug: 'nouvelle' }]);
    vi.spyOn(store, 'registerThread').mockImplementationOnce(() => {
      throw new Error('disque plein');
    });
    const remove = vi.fn().mockResolvedValue(undefined);
    const create = vi.fn().mockResolvedValue({ id: 't2', delete: remove });
    const report = await syncNow(create);
    expect(report.failed).toEqual(['nouvelle']);
    expect(remove).toHaveBeenCalledOnce();
  });
});

describe('perso renommé : son post suit', () => {
  const RENAMED = {
    ...DAHLIA,
    slug: 'dahlia-prime',
    name: 'Dahlia Prime',
    href: '/characters/dahlia-prime',
  };
  function post(over: { ownerId?: string; archived?: boolean } = {}) {
    const welcome = { author: { id: 'bot' }, edit: vi.fn().mockResolvedValue(undefined) };
    const thread = {
      isThread: () => true,
      ownerId: 'bot',
      archived: false,
      ...over,
      edit: vi.fn().mockResolvedValue(undefined),
      setArchived: vi.fn().mockResolvedValue(undefined),
      fetchStarterMessage: () => Promise.resolve(welcome),
    };
    const fetch = vi.fn().mockResolvedValue(thread);
    const client = { user: { id: 'bot' }, channels: { fetch } } as unknown as Client;
    return { client, thread, welcome, fetch };
  }
  beforeEach(() => {
    getCharacters.mockResolvedValue([RENAMED]);
  });

  it('titre et lien réécrits une seule fois, post archivé ensuite', async () => {
    const { client, thread, welcome, fetch } = post({ archived: true });
    await syncForumPosts(client, store, true);
    await syncForumPosts(client, store, true);
    expect(fetch).toHaveBeenCalledOnce();
    expect(thread.edit).toHaveBeenCalledWith({ name: 'Dahlia Prime', archived: false });
    expect(String(welcome.edit.mock.calls[0]![0])).toContain('/characters/dahlia-prime');
    expect(thread.setArchived).toHaveBeenCalledWith(true);
  });

  it('Discord en panne : retenté au passage suivant', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client, thread, welcome } = post();
    thread.edit.mockRejectedValueOnce(new Error('503'));
    await syncForumPosts(client, store, true);
    expect(welcome.edit).not.toHaveBeenCalled();
    await syncForumPosts(client, store, true);
    expect(welcome.edit).toHaveBeenCalledOnce();
  });

  it('post ouvert par un membre : laissé tel quel', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { client, thread } = post({ ownerId: 'u1' });
    await syncForumPosts(client, store, true);
    expect(thread.edit).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join()).not.toContain('réécrit');
    log.mockRestore();
  });
});

describe('tryAddReview — dépôt en direct par id', () => {
  const live = (id: string, threadId = 't1') =>
    ({
      id,
      channelId: threadId,
      content: '4/5\nTrès bon.',
      member: null,
      createdAt: new Date('2026-07-01T00:00:00Z'),
      author: { id: 'u1', username: 'u1', displayName: 'u1', avatar: null },
    }) as unknown as Parameters<typeof tryAddReview>[1];

  it('même membre, même perso : le second est refusé', () => {
    expect(tryAddReview(store, live('m1'))).toBeNull();
    expect(tryAddReview(store, live('m2'))).toBe('duplicate');
    expect(store.reviewsFor('1').map((r) => r.id)).toEqual(['m1']);
  });

  it('post pas encore rempli : review gardée par slug', () => {
    store.registerThread('t1', null, 'dahlia');
    expect(tryAddReview(store, live('m1'))).toBeNull();
    expect(store.reviewsForSlug('dahlia').map((r) => r.id)).toEqual(['m1']);
  });
});
