/**
 * Rate limiter par utilisateur — fenêtre glissante en mémoire. Protège les
 * commandes slash du spam (même rôle que celui du bot V2, sans minuteur : la
 * purge se fait à la consultation, au plus une fois par fenêtre pour les
 * utilisateurs qui ne reviennent pas).
 */
const WINDOW_MS = 60_000;
const MAX_IN_WINDOW = 10;

const hits = new Map<string, number[]>();
let lastSweep = 0;

/** Oublie les utilisateurs dont le dernier appel est sorti de la fenêtre. */
function sweep(now: number): void {
  if (now - lastSweep < WINDOW_MS) return;
  lastSweep = now;
  for (const [userId, list] of hits) {
    if (now - list[list.length - 1]! >= WINDOW_MS) hits.delete(userId);
  }
}

/** Utilisateurs gardés en mémoire (tests). */
export const trackedUsers = (): number => hits.size;

/** Consomme un jeton ; refus = temps d'attente en secondes. */
export function consume(userId: string): { allowed: true } | { allowed: false; retryInS: number } {
  const now = Date.now();
  sweep(now);
  const list = (hits.get(userId) ?? []).filter((t) => now - t < WINDOW_MS);
  if (list.length >= MAX_IN_WINDOW) {
    const retryInS = Math.ceil((WINDOW_MS - (now - list[0]!)) / 1000);
    hits.set(userId, list);
    return { allowed: false, retryInS };
  }
  list.push(now);
  hits.set(userId, list);
  return { allowed: true };
}
