import { Router } from 'express';
import { readSetting, safeJson, writeSetting } from './db';
import { requireAdmin } from './auth';

export const settingsRouter = Router();

export interface StoreSettingsDto {
  storeName: string;
  supportEmail: string;
  currencyLocked: boolean;
  autoRevealDriveLink: boolean;
  downloadExpiryNotice: string;
}

const SETTINGS_KEY = 'storefront';

const DEFAULT_SETTINGS: StoreSettingsDto = {
  storeName: 'PixelVault Store',
  // Generic default: the owner sets their real address from Admin → Settings.
  // A personal address must never be baked into the source.
  supportEmail: 'support@pixelvault.invalid',
  currencyLocked: true,
  autoRevealDriveLink: true,
  downloadExpiryNotice:
    'Keep your license key safe. Drive mirrors are private to your purchase and may be re-issued on request.'
};

const read = (): StoreSettingsDto => ({
  ...DEFAULT_SETTINGS,
  ...safeJson<Partial<StoreSettingsDto>>(readSetting(SETTINGS_KEY), {})
});

const clean = (value: unknown, fallback: string, max: number): string => {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : fallback;
};

settingsRouter.get('/', (_req, res) => {
  res.json({ settings: read() });
});

settingsRouter.put('/', requireAdmin, (req, res) => {
  const current = read();
  const body = req.body || {};

  const next: StoreSettingsDto = {
    storeName: clean(body.storeName, current.storeName, 80),
    supportEmail: clean(body.supportEmail, current.supportEmail, 160),
    currencyLocked:
      typeof body.currencyLocked === 'boolean' ? body.currencyLocked : current.currencyLocked,
    autoRevealDriveLink:
      typeof body.autoRevealDriveLink === 'boolean'
        ? body.autoRevealDriveLink
        : current.autoRevealDriveLink,
    downloadExpiryNotice:
      typeof body.downloadExpiryNotice === 'string'
        ? body.downloadExpiryNotice.trim().slice(0, 500)
        : current.downloadExpiryNotice
  };

  writeSetting(SETTINGS_KEY, JSON.stringify(next));
  res.json({ settings: next });
});
