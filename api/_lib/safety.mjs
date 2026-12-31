export const PAPER_ONLY = {
  mode: 'SIGNAL_ONLY',
  authorization: 'PAPER_ONLY',
  liveOrdersEnabled: false,
  orderPlacementEnabled: false,
  accountAccess: false,
  humanConfirmationRequired: true
};

const FORBIDDEN_KEY = /(account|balance|leverage|quantity|qty|position|notional|order|api[_-]?key|secret)/i;
const DISABLED_FLAGS = new Set([
  'live_orders_enabled', 'order_placement_enabled', 'order_placement', 'account_access',
  'account_api', 'order_api', 'automatic_trading', 'liveOrdersEnabled',
  'orderPlacementEnabled', 'orderPlacement', 'accountAccess', 'accountApi', 'orderApi'
]);

export function assertPaperOnly(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('invalid_record');
  if (record.authorization_mode !== undefined && record.authorization_mode !== 'PAPER_ONLY') {
    throw new Error('paper_only_required');
  }
  if (record.live_orders_enabled === true || record.order_placement_enabled === true) {
    throw new Error('live_orders_disabled');
  }
  for (const key of Object.keys(record)) {
    if (DISABLED_FLAGS.has(key)) {
      if (record[key] !== false) throw new Error('live_orders_disabled');
      continue;
    }
    if (FORBIDDEN_KEY.test(key)) throw new Error(`forbidden_field:${key}`);
    if (record[key] && typeof record[key] === 'object') {
      for (const child of Array.isArray(record[key]) ? record[key] : [record[key]]) {
        if (child && typeof child === 'object') assertPaperOnly(child);
      }
    }
  }
  return true;
}

export function safetyEnvelope(extra = {}) {
  return { ...PAPER_ONLY, ...extra };
}
