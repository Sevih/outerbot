/**
 * Logs structurés minimaux — stdout/stderr, un préfixe de niveau, l'heure UTC.
 * Docker capte la sortie ; pas de fichier, pas de dépendance. Une erreur au
 * niveau `error` porte sa pile : le message seul ne dit pas d'où elle vient.
 */
function line(level: string, msg: string, extra?: unknown, stack = false): string {
  const ts = new Date().toISOString();
  const detail =
    extra === undefined
      ? ''
      : ' ' +
        (extra instanceof Error ? (stack && extra.stack) || extra.message : JSON.stringify(extra));
  return `${ts} [${level}] ${msg}${detail}`;
}

export const logger = {
  info: (msg: string, extra?: unknown) => console.log(line('info', msg, extra)),
  warn: (msg: string, extra?: unknown) => console.warn(line('warn', msg, extra)),
  error: (msg: string, extra?: unknown) => console.error(line('error', msg, extra, true)),
};
