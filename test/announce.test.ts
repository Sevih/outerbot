/**
 * Annonces — ce qui part dans le salon. Si un de ces tests casse, le bot
 * reposte de l'historique ou rate une nouveauté.
 */
import { describe, expect, it } from 'vitest';
import {
  couponButtons,
  couponEmbed,
  legacyNewsKey,
  newCoupons,
  newNews,
  newsEmbed,
  newsKey,
  NEWS_MAX_AGE_DAYS,
} from '../src/announce/core.js';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import type { WikiChangelogEntry, WikiCoupon } from '../src/wiki/client.js';

const coupon = (over: Partial<WikiCoupon> = {}): WikiCoupon => ({
  code: 'GOLDMOONPTY',
  start: '2026-09-23',
  end: '2026-10-31',
  rewards: [{ name: 'Gold', qty: '1000000' }],
  href: '/coupons',
  redeemUrl: 'https://redeem.example/coupon?lang=en',
  ...over,
});

const entry = (over: Partial<WikiChangelogEntry> = {}): WikiChangelogEntry => ({
  date: '2026-09-25',
  type: 'news',
  title: 'Outerpedia in French and Spanish',
  content: ['First **line**.', 'Second line.'],
  href: '/changelog',
  ...over,
});

describe('sélection des nouveautés', () => {
  it('coupons : seuls les codes jamais annoncés', () => {
    const list = [coupon(), coupon({ code: 'NEWCODE' })];
    expect(newCoupons(list, new Set(['GOLDMOONPTY'])).map((c) => c.code)).toEqual(['NEWCODE']);
  });

  it('journal : inconnues ET récentes, la plus ancienne d’abord', () => {
    const list = [
      entry({ date: '2026-09-25', title: 'B' }),
      entry({ date: '2026-09-24', title: 'A' }),
      entry({ date: '2026-09-25', title: 'Déjà vue' }),
      entry({ date: '2026-09-01', title: 'Vieille, titre corrigé' }),
    ];
    const seen = new Set([newsKey(list[2]!)]);
    expect(newNews(list, seen, '2026-09-25').map((e) => e.title)).toEqual(['A', 'B']);
  });

  it('journal : la clé est l’id servi par le site, l’ancienne date|titre sans id', () => {
    expect(newsKey(entry({ id: 'b0f61048' }))).toBe('b0f61048');
    expect(newsKey(entry())).toBe('2026-09-25|Outerpedia in French and Spanish');
    expect(legacyNewsKey(entry({ id: 'b0f61048' }))).toBe(
      '2026-09-25|Outerpedia in French and Spanish',
    );
  });

  it('journal : une entrée annoncée sous l’ancienne clé n’est pas repostée', () => {
    const known = entry({ id: 'aaaa0001', title: 'Déjà annoncée' });
    const fresh = entry({ id: 'aaaa0002', title: 'Nouvelle' });
    const seen = new Set([legacyNewsKey(known)]);
    const out = newNews([known, fresh], seen, '2026-09-25');
    expect(out.map((e) => e.title)).toEqual(['Nouvelle']);
    expect(out.map(newsKey)).toEqual(['aaaa0002']);
  });

  it('journal : une entrée annoncée sous son id n’est pas repostée, même titre corrigé', () => {
    const seen = new Set(['aaaa0001']);
    const out = newNews([entry({ id: 'aaaa0001', title: 'Titre corrigé' })], seen, '2026-09-25');
    expect(out).toEqual([]);
  });

  it(`journal : la borne d'ancienneté est de ${NEWS_MAX_AGE_DAYS} jours, bornes incluses`, () => {
    const list = [entry({ date: '2026-09-23', title: 'limite' }), entry({ date: '2026-09-22' })];
    expect(newNews(list, new Set(), '2026-09-25').map((e) => e.title)).toEqual(['limite']);
  });
});

describe('embeds', () => {
  it('coupon : code copiable, quantités lisibles, fin de validité en clair', () => {
    const e = couponEmbed(coupon({ href: '/fr-free/coupons' }), 'https://outerpedia.com');
    // Lien = base + chemin servi, sans rien reconstruire.
    expect(e.url).toBe('https://outerpedia.com/fr-free/coupons');
    expect(e.description).toContain('`GOLDMOONPTY`');
    expect(e.description).toContain('• Gold ×1,000,000');
    const spaced = couponEmbed(coupon({ rewards: [{ name: 'Gold', qty: '1 000 000' }] }), '');
    expect(spaced.description).toContain('• Gold ×1,000,000');
    // Date EN CLAIR (un horodatage `:D` la décalerait selon le fuseau du
    // lecteur), plus un relatif, juste partout.
    const end = Date.parse('2026-10-31T23:59:59Z') / 1000;
    expect(e.description).toContain('Valid until **2026-10-31** (UTC)');
    expect(e.description).toContain(`<t:${end}:R>`);
    expect(e.description).not.toContain(':D>');
  });

  it('coupon : sans href (aperçu de /coupon), pas de lien de titre', () => {
    const c = coupon();
    delete c.href;
    expect(couponEmbed(c, 'https://outerpedia.com')).not.toHaveProperty('url');
  });

  it('coupon : un seul bouton, Redeem, vers l’URL servie par le site', () => {
    const buttons = couponButtons(coupon())?.components;
    expect(buttons).toHaveLength(1);
    const [redeem] = buttons ?? [];
    expect(redeem && 'url' in redeem && redeem.url).toBe('https://redeem.example/coupon?lang=en');
  });

  it('coupon : sans redeemUrl, pas de bouton', () => {
    const c = coupon();
    delete c.redeemUrl;
    expect(couponButtons(c)).toBeUndefined();
  });

  it('journal : lien du site, vignette sur le CDN, date en horodatage', () => {
    const e = newsEmbed(
      entry({ href: '/characters/titia', thumb: '/images/x.png', type: 'character' }),
      'https://outerpedia.com',
      'https://img.outerpedia.com',
    );
    expect(e.url).toBe('https://outerpedia.com/characters/titia');
    expect(e.thumbnail?.url).toBe('https://img.outerpedia.com/images/x.png');
    expect(e.author?.name).toContain('Character');
    expect(e.description).toBe('First **line**.\n\nSecond line.');
    expect(e.timestamp).toBe('2026-09-25T00:00:00.000Z');
  });

  it('journal : liens markdown internes rendus absolus, externes intacts', () => {
    const e = newsEmbed(
      entry({
        content: [
          'Code on our [Promo Codes](/coupons) page.',
          '[Survey](https://forms.gle/x) · (not a link)',
        ],
      }),
      'https://outerpedia.com',
      'https://img.outerpedia.com',
    );
    expect(e.description).toBe(
      'Code on our [Promo Codes](https://outerpedia.com/coupons) page.\n\n[Survey](https://forms.gle/x) · (not a link)',
    );
  });

  it('journal : pas de vignette sans image', () => {
    expect(newsEmbed(entry(), 'a', 'b').thumbnail).toBeUndefined();
  });
});

describe('Store — annonces', () => {
  it('marquage idempotent, séparé par type', () => {
    const store = new Store(openDb(':memory:'));
    store.markAnnounced('coupon', ['A', 'B']);
    store.markAnnounced('coupon', ['A']);
    store.markAnnounced('news', ['A']);
    expect(store.announcedKeys('coupon')).toEqual(new Set(['A', 'B']));
    expect(store.announcedKeys('news')).toEqual(new Set(['A']));
  });
});
