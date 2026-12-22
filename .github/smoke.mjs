/**
 * Essai de démarrage de l'image, lancé par la CI AVANT de la publier (R-311) :
 *   docker run --rm -i <image> node --input-type=module - < .github/smoke.mjs
 * Tout sauf la connexion à Discord (pas de jeton ici) : le binaire natif de
 * better-sqlite3 se charge, /data est inscriptible par l'utilisateur du
 * conteneur, les migrations passent, chaque commande se construit, et l'API
 * HTTP répond (503 sur /health : client Discord pas connecté, c'est attendu).
 */
import assert from 'node:assert/strict';

Object.assign(process.env, {
  DISCORD_TOKEN: 'smoke',
  CLIENT_ID: '1',
  GUILD_ID: '2',
  ADMIN_USER_ID: '3',
  REVIEW_FORUM_ID: '4',
});

const load = (path) => import(`${process.cwd()}/dist/${path}`);
const { config } = await load('config.js');
const { openDb } = await load('db/db.js');
const { Store } = await load('db/store.js');
const { commands } = await load('commands/index.js');
const { startHttpServer } = await load('http/server.js');

const store = new Store(openDb(config.db.path));
assert.equal(store.countThreads(), 0);
assert.ok(commands.length > 0);
for (const c of commands) c.data.toJSON();

const server = startHttpServer(store, { isReady: () => false });
const base = `http://127.0.0.1:${config.http.port}`;
const health = await fetch(`${base}/health`);
assert.equal(health.status, 503);
assert.equal((await health.json()).status, 'unhealthy');
const reviews = await fetch(`${base}/reviews`);
assert.equal(reviews.status, 200);
assert.deepEqual(await reviews.json(), {});
server.close();
console.log(`image bonne : ${commands.length} commandes, base et API HTTP répondent`);
process.exit(0);
