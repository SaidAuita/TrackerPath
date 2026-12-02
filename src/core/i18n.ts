import { de, es, fr } from './locales/de_es_fr.ts';
import { en, type TranslationDict, type TranslationKey } from './locales/en.ts';
import { ja, pt, zh } from './locales/pt_ja_zh.ts';
import { ru } from './locales/ru.ts';
import type { AppLanguage, ResolvedLanguage } from './types.ts';

export type { TranslationKey };

export const SUPPORTED_LANGUAGES: Array<{ code: AppLanguage; label: string }> = [
  { code: 'auto', label: 'Auto (Browser)' },
  { code: 'en', label: 'English' },
  { code: 'ru', label: 'Русский' },
  { code: 'de', label: 'Deutsch' },
  { code: 'es', label: 'Español' },
  { code: 'fr', label: 'Français' },
  { code: 'pt', label: 'Português' },
  { code: 'ja', label: '日本語' },
  { code: 'zh', label: '中文' },
];

const DICTS: Record<ResolvedLanguage, TranslationDict> = {
  en,
  ru,
  de,
  es,
  fr,
  pt,
  ja,
  zh,
};

let currentSetting: AppLanguage = 'auto';

export function detectBrowserLanguage(): ResolvedLanguage {
  let raw = '';
  try {
    if (typeof chrome !== 'undefined' && chrome.i18n?.getUILanguage) {
      raw = chrome.i18n.getUILanguage();
    } else if (typeof navigator !== 'undefined') {
      raw = navigator.language || '';
    }
  } catch {
    // ignore outside browser
  }
  const code = raw.trim().toLowerCase().split(/[-_]/)[0];
  if (code in DICTS) {
    return code as ResolvedLanguage;
  }
  return 'en';
}

export function setCurrentLanguage(lang?: AppLanguage): ResolvedLanguage {
  currentSetting = lang ?? 'auto';
  return getEffectiveLanguage();
}

export function getEffectiveLanguage(): ResolvedLanguage {
  if (currentSetting !== 'auto' && currentSetting in DICTS) {
    return currentSetting;
  }
  return detectBrowserLanguage();
}

export function bi(enText: string, ruText: string): string {
  return getEffectiveLanguage() === 'ru' ? ruText : enText;
}

export function getDateLocale(): string {
  switch (getEffectiveLanguage()) {
    case 'ru':
      return 'ru-RU';
    case 'de':
      return 'de-DE';
    case 'es':
      return 'es-ES';
    case 'fr':
      return 'fr-FR';
    case 'pt':
      return 'pt-PT';
    case 'ja':
      return 'ja-JP';
    case 'zh':
      return 'zh-CN';
    default:
      return 'en-US';
  }
}

export function t(key: TranslationKey, params?: Record<string, string | number>): string {
  const lang = getEffectiveLanguage();
  const dict = DICTS[lang] ?? en;
  let template = dict[key] ?? en[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      template = template.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
    }
  }
  return template;
}

export function applyDomTranslations(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n') as TranslationKey | null;
    if (key) el.textContent = t(key);
  });
  root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-i18n-placeholder]').forEach((el) => {
    const key = el.getAttribute('data-i18n-placeholder') as TranslationKey | null;
    if (key) el.placeholder = t(key);
  });
  root.querySelectorAll<HTMLElement>('[data-i18n-title]').forEach((el) => {
    const key = el.getAttribute('data-i18n-title') as TranslationKey | null;
    if (key) el.title = t(key);
  });
}
