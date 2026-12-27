/** Suivi de la connexion à Discord : une ligne par coupure, rattrapage si la session est perdue. */
import { Client, Events } from 'discord.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { watchGateway } from '../src/lib/gateway.js';
import { logger } from '../src/lib/logger.js';

let client: Client;
const onNewSession = vi.fn();
const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
const info = vi.spyOn(logger, 'info').mockImplementation(() => {});

beforeEach(() => {
  client = new Client({ intents: [] });
  watchGateway(client, onNewSession);
  client.emit(Events.ShardReady, 0, undefined); // connexion du démarrage
});
afterEach(() => {
  vi.clearAllMocks();
});

it('démarrage : rien au journal, pas de rattrapage demandé', () => {
  expect(info).not.toHaveBeenCalled();
  expect(onNewSession).not.toHaveBeenCalled();
});

it('coupure reprise : une ligne au début, une au retour, pas de rattrapage', () => {
  for (let i = 0; i < 5; i++) {
    client.emit(Events.ShardError, new Error('HTTP 502'), 0);
    client.emit(Events.ShardReconnecting, 0);
  }
  client.emit(Events.ShardResume, 0, 3);
  expect(warn).toHaveBeenCalledOnce();
  expect(error).toHaveBeenCalledOnce();
  expect(info).toHaveBeenCalledOnce();
  expect(onNewSession).not.toHaveBeenCalled();

  client.emit(Events.ShardReconnecting, 0);
  expect(warn).toHaveBeenCalledTimes(2);
});

it('session perdue : rattrapage demandé', () => {
  client.emit(Events.ShardReconnecting, 0);
  client.emit(Events.ShardReady, 0, undefined);
  expect(onNewSession).toHaveBeenCalledOnce();
});

it('refus définitif : dit au journal avec son code', () => {
  client.emit(Events.ShardDisconnect, { code: 4004, reason: '', wasClean: true }, 0);
  expect(error.mock.calls[0]![0]).toContain('4004');
});
