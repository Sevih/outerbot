/** API HTTP : codes de réponse, et aucune requête ne peut arrêter le process. */
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, Status } from 'discord.js';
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

import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { requestHandler } from '../src/http/server.js';

let server: Server;
let store: Store;
let client: Client;
let shard: { status: Status };

/** Requête brute : `fetch` normaliserait un chemin comme `//`. */
const status = (path: string, method = 'GET') =>
  new Promise<number>((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    request({ port, path, method, host: '127.0.0.1' }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    })
      .on('error', reject)
      .end();
  });

beforeEach(async () => {
  store = new Store(openDb(':memory:'));
  // Un vrai client, prêt et connecté : son `isReady()` ne redescend jamais.
  client = new Client({ intents: [] });
  shard = { status: Status.Ready };
  client.ws.status = Status.Ready;
  client.ws.shards.set(0, shard as never);
  server = createServer(requestHandler(store, client));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
});
afterEach(() => new Promise((r) => server.close(r)));

describe('API HTTP', () => {
  it('routes du contrat, route inconnue, autre méthode', async () => {
    expect(await status('/reviews')).toBe(200);
    expect(await status('/reviews/dahlia')).toBe(200);
    expect(await status('/ailleurs')).toBe(404);
    expect(await status('/reviews', 'POST')).toBe(405);
  });

  it('/health : 503 avant la connexion, et pendant une coupure', async () => {
    expect(await status('/health')).toBe(200);
    for (const cut of [Status.Connecting, Status.Resuming, Status.Disconnected]) {
      shard.status = cut;
      expect(client.isReady()).toBe(true);
      expect(await status('/health')).toBe(503);
    }
    shard.status = Status.Ready;
    expect(await status('/health')).toBe(200);
    client.ws.status = Status.Idle;
    expect(await status('/health')).toBe(503);
  });

  it('adresse invalide : 400 ; erreur de la base : 500 ; et le serveur répond encore', async () => {
    expect(await status('//')).toBe(400);
    vi.spyOn(store, 'summary').mockImplementationOnce(() => {
      throw new Error('disk I/O error');
    });
    expect(await status('/reviews')).toBe(500);
    expect(await status('/reviews')).toBe(200);
  });
});
