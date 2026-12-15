import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import type { Locale } from '../types';

interface LocaleSwitcherProps {
  locale: Locale;
  onChange: (locale: Locale) => void;
}

function LocaleSwitcher({ locale, onChange }: LocaleSwitcherProps) {
  const { t } = useTranslation();

  return (
    <div className="locale-switcher" role="group" aria-label={t('common:language')}>
      <button
        type="button"
        className="button button-secondary locale-code"
        aria-label={t('common:english')}
        title={t('common:english')}
        aria-pressed={locale === 'en'}
        onClick={() => onChange('en')}
      >
        EN
      </button>
      <button
        type="button"
        className="button button-secondary locale-code"
        aria-label={t('common:spanish')}
        title={t('common:spanish')}
        aria-pressed={locale === 'es'}
        onClick={() => onChange('es')}
      >
        ES
      </button>
    </div>
  );
}

export default memo(LocaleSwitcher);
