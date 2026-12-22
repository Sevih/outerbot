/** Petits outils de texte PURS (sans Discord), partagés par les commandes. */

/** « a, b, c », coupé entre deux éléments au-delà de `limit`, avec le nombre restant. */
export function joinWithin(items: readonly string[], limit: number): string {
  let out = '';
  for (const [i, item] of items.entries()) {
    const next = out ? `${out}, ${item}` : item;
    if (next.length > limit) return `${out}${out ? ', ' : ''}… +${items.length - i}`;
    out = next;
  }
  return out;
}

/**
 * En-tête + lignes, sous `limit` caractères (2000 pour un message Discord,
 * 1024 pour un champ d'embed) : on garde des lignes ENTIÈRES (jamais un lien
 * coupé) et, si tout ne tient pas, on finit par « … and N more ». Sans en-tête
 * (`null`), le texte commence à la première ligne. La longueur se compte en
 * unités UTF-16, comme JavaScript : c'est au moins autant que ce que Discord
 * compte.
 */
export function fitLines(header: string | null, lines: readonly string[], limit = 2000): string {
  const head = header === null ? [] : [header];
  const full = [...head, ...lines].join('\n');
  if (full.length <= limit) return full;

  // Place réservée à la ligne de fin, au pire cas (N = toutes les lignes).
  const reserve = `\n… and ${lines.length} more`.length;
  const kept: string[] = [...head];
  let length = header?.length ?? -1; // -1 : pas de saut de ligne avant la 1re ligne
  for (const line of lines) {
    if (length + 1 + line.length + reserve > limit) break;
    kept.push(line);
    length += 1 + line.length;
  }
  kept.push(`… and ${lines.length - (kept.length - head.length)} more`);
  return kept.join('\n');
}
