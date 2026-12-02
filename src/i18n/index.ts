import { EN_MESSAGES, type I18nCatalog, type I18nKey } from './en.ts';
import { JA_MESSAGES } from './ja.ts';

export type { I18nCatalog, I18nKey };
export type SupportedLocale = 'en' | 'ja';

export function resolveLocale(
  setting: string | undefined,
  orcaLocale: string | undefined,
): SupportedLocale {
  if (setting === 'en' || setting === 'ja') return setting;
  if (orcaLocale && orcaLocale.toLowerCase().startsWith('ja')) return 'ja';
  return 'en';
}

export function getCatalog(locale: SupportedLocale): I18nCatalog {
  return locale === 'ja' ? JA_MESSAGES : EN_MESSAGES;
}

export function t(locale: SupportedLocale, key: I18nKey): string {
  return getCatalog(locale)[key];
}
