import { Router } from 'express';
import { db, nowIso, randomId, safeJson } from './db';
import { requireAdmin } from './auth';

export const gatewaysRouter = Router();

interface GatewayRow {
  id: string;
  kind: string;
  label: string;
  description: string;
  enabled: number;
  config_json: string;
  instructions: string;
  sort_order: number;
  updated_at: string;
}

export interface GatewayDto {
  id: string;
  kind: string;
  label: string;
  description: string;
  enabled: boolean;
  instructions: string;
  sortOrder: number;
  // razorpay keys are never returned to buyers
  razorpayKeyId?: string;
  upiId?: string;
  payeeName?: string;
  upiQrImage?: string;
  cardProcessor?: string;
  cryptoSymbol?: string;
  cryptoNetwork?: string;
  cryptoWalletAddress?: string;
  cryptoQrImage?: string;
  walletLabel?: string;
}

export const rowToGateway = (row: GatewayRow, includeSecrets = false): GatewayDto => {
  const cfg = safeJson<Record<string, string>>(row.config_json, {});
  const dto: GatewayDto = {
    id: row.id,
    kind: row.kind,
    label: row.label,
    description: row.description,
    enabled: !!row.enabled,
    instructions: row.instructions,
    sortOrder: row.sort_order,
    upiId: cfg.upiId,
    payeeName: cfg.payeeName,
    upiQrImage: cfg.upiQrImage,
    cardProcessor: cfg.cardProcessor,
    cryptoSymbol: cfg.cryptoSymbol,
    cryptoNetwork: cfg.cryptoNetwork,
    cryptoWalletAddress: cfg.cryptoWalletAddress,
    cryptoQrImage: cfg.cryptoQrImage,
    walletLabel: cfg.walletLabel
  };
  if (includeSecrets) {
    dto.razorpayKeyId = cfg.razorpayKeyId;
  }
  return dto;
};

const listRows = () =>
  db.prepare('SELECT * FROM payment_gateways ORDER BY sort_order ASC').all() as GatewayRow[];

gatewaysRouter.get('/', (_req, res) => {
  res.json({ gateways: listRows().map(r => rowToGateway(r)) });
});

gatewaysRouter.put('/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM payment_gateways WHERE id = ?').get(req.params.id) as
    | GatewayRow
    | undefined;
  if (!row) {
    res.status(404).json({ error: 'Gateway not found.' });
    return;
  }

  const body = req.body || {};
  // Both shapes are accepted: flat fields, or a nested `config` object.
  const incoming = { ...(body.config && typeof body.config === 'object' ? body.config : {}), ...body };
  const nextCfg: Record<string, string> = { ...safeJson<Record<string, string>>(row.config_json, {}) };

  // Only overwrite a config key when the admin actually sent one (so blank
  // fields clear the value, and omitted fields keep the stored secret).
  const configKeys = [
    'razorpayKeyId',
    'razorpayKeySecret',
    'upiId',
    'payeeName',
    'upiQrImage',
    'cardProcessor',
    'cryptoSymbol',
    'cryptoNetwork',
    'cryptoWalletAddress',
    'cryptoQrImage',
    'walletLabel'
  ];
  for (const key of configKeys) {
    if (key in incoming) {
      const value = incoming[key];
      nextCfg[key] = typeof value === 'string' ? value : '';
    }
  }

  db.prepare(
    `UPDATE payment_gateways
     SET kind = ?, label = ?, description = ?, enabled = ?, config_json = ?, instructions = ?, sort_order = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    body.kind ?? row.kind,
    body.label ?? row.label,
    body.description ?? row.description,
    'enabled' in body ? (body.enabled ? 1 : 0) : row.enabled,
    JSON.stringify(nextCfg),
    body.instructions ?? row.instructions,
    Number(body.sortOrder ?? row.sort_order),
    nowIso(),
    row.id
  );

  const updated = db.prepare('SELECT * FROM payment_gateways WHERE id = ?').get(row.id) as GatewayRow;
  res.json({ gateway: rowToGateway(updated, true) });
});

gatewaysRouter.post('/', requireAdmin, (req, res) => {
  const body = req.body || {};
  const kind = body.kind || 'razorpay';
  const id = randomId('gw');
  const ts = nowIso();
  const cfg: Record<string, string> = {};
  for (const [k, v] of Object.entries(body.config || {})) {
    if (typeof v === 'string') cfg[k] = v;
  }
  db.prepare(
    `INSERT INTO payment_gateways (id, kind, label, description, enabled, config_json, instructions, sort_order, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    kind,
    body.label || `${kind} gateway`,
    body.description || '',
    body.enabled ? 1 : 0,
    JSON.stringify(cfg),
    body.instructions || '',
    Number(body.sortOrder) || 99,
    ts
  );
  const row = db.prepare('SELECT * FROM payment_gateways WHERE id = ?').get(id) as GatewayRow;
  res.status(201).json({ gateway: rowToGateway(row, true) });
});

gatewaysRouter.delete('/:id', requireAdmin, (req, res) => {
  if (req.params.id === 'gw_razorpay') {
    res.status(400).json({ error: 'The Razorpay gateway is required and cannot be removed.' });
    return;
  }
  const info = db.prepare('DELETE FROM payment_gateways WHERE id = ?').run(req.params.id);
  if (info.changes === 0) {
    res.status(404).json({ error: 'Gateway not found.' });
    return;
  }
  res.json({ ok: true });
});

/** Reports which gateway is fully configured, so the admin UI can warn early. */
gatewaysRouter.get('/status/all', requireAdmin, (_req, res) => {
  const rows = listRows();
  res.json({
    gateways: rows.map(r => {
      const cfg = safeJson<Record<string, string>>(r.config_json, {});
      return {
        ...rowToGateway(r, true),
        configured:
          r.kind === 'razorpay'
            ? Boolean(cfg.razorpayKeyId && cfg.razorpayKeySecret)
            : r.kind === 'wallet'
              ? true
              : true
      };
    })
  });
});
