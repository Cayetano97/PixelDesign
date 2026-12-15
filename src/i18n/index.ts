// react-i18next setup: inline EN/ES resources, namespaces editor/common/errors.
// No hardcoded user strings anywhere else; every component renders via t().
// Locales stay inline (not lazy-loaded) on purpose: two tiny dictionaries,
// instant EN/ES switching with zero suspense or refetch, and no extra
// network chunk for a client-only tool that must work fully offline.

import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from './en.json';
import es from './es.json';

void i18n.use(initReactI18next).init({
  resources: {
    en: { editor: en.editor, common: en.common, errors: en.errors },
    es: { editor: es.editor, common: es.common, errors: es.errors },
  },
  lng: 'en',
  fallbackLng: 'en',
  ns: ['editor', 'common', 'errors'],
  defaultNS: 'editor',
  interpolation: { escapeValue: false },
});

export default i18n;
