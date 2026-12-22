/** Journal : la pile au niveau `error`, le message seul en `warn`. */
import { expect, it, vi } from 'vitest';
import { logger } from '../src/lib/logger.js';

it('la pile n’est écrite qu’au niveau error', () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const e = new TypeError('valeur absente');
  logger.error('commande en erreur', e);
  logger.warn('repli', e);
  expect(error.mock.calls[0]![0]).toContain('TypeError: valeur absente\n    at ');
  expect(warn.mock.calls[0]![0]).toMatch(/repli valeur absente$/);
});
