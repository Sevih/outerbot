import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { consume, trackedUsers } from '../src/lib/rate-limiter.js';

// Le module garde son état : chaque test part d'une date plus tardive.
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('consume — 10 commandes par minute et par utilisateur', () => {
  it('refuse la 11e, dit l’attente, puis accepte une fois la fenêtre passée', () => {
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    for (let i = 0; i < 10; i++) expect(consume('u1')).toEqual({ allowed: true });
    vi.advanceTimersByTime(20_000);
    expect(consume('u1')).toEqual({ allowed: false, retryInS: 40 });
    expect(consume('u2')).toEqual({ allowed: true }); // chacun sa fenêtre
    vi.advanceTimersByTime(40_000);
    expect(consume('u1')).toEqual({ allowed: true });
  });

  it('oublie les utilisateurs qui ne reviennent pas (R-318)', () => {
    vi.setSystemTime(new Date('2031-01-01T00:00:00Z'));
    for (let i = 0; i < 50; i++) consume(`passager-${i}`);
    expect(trackedUsers()).toBeGreaterThanOrEqual(50);
    vi.advanceTimersByTime(60_000);
    consume('u3');
    expect(trackedUsers()).toBe(1);
  });
});
