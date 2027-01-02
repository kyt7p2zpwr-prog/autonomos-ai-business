function amount(value) {
  try {
    const parsed = BigInt(value ?? 0);
    return parsed >= 0n ? parsed : 0n;
  } catch {
    return 0n;
  }
}

function netTotalsByCurrency(rows) {
  const totals = new Map();
  for (const row of rows) {
    const currency = String(row.currency || "UNK").trim().toUpperCase();
    const type = String(row.entry_type || "unknown");
    const amountValue = amount(row.amount_minor);
    const bucket = totals.get(currency) || { grossRevenue: 0n, refunds: 0n, fees: 0n, expenses: 0n, taxes: 0n, adjustments: 0n };
    if (type === "revenue") bucket.grossRevenue += amountValue;
    else if (type === "refund") bucket.refunds += amountValue;
    else if (type === "fee") bucket.fees += amountValue;
    else if (type === "expense") bucket.expenses += amountValue;
    else if (type === "tax") bucket.taxes += amountValue;
    else if (type === "adjustment") bucket.adjustments += amountValue;
    totals.set(currency, bucket);
  }
  return [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, v]) => ({
    currency,
    grossRevenueMinor: v.grossRevenue.toString(),
    refundsMinor: v.refunds.toString(),
    feesMinor: v.fees.toString(),
    expensesMinor: v.expenses.toString(),
    taxesMinor: v.taxes.toString(),
    adjustmentsExcludedMinor: v.adjustments.toString(),
    netAfterRecordedRefundsFeesExpensesAndTaxesMinor: (v.grossRevenue - v.refunds - v.fees - v.expenses - v.taxes).toString()
  }));
}

function groupedTotals(rows, key) {
  const totals = new Map();
  for (const row of rows) {
    const currency = String(row.currency || "UNK").trim().toUpperCase();
    const label = String(row[key] || "unknown");
    const id = `${currency}:${label}`;
    totals.set(id, (totals.get(id) || 0n) + amount(row.amount_minor));
  }
  return [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, total]) => {
    const [currency, type] = id.split(":");
    return { currency, type, amountMinor: total.toString() };
  });
}

export function buildFinanceReconciliation({ orders = [], paymentEvents = [], ledgerEntries = [] }) {
  const verifiedEvents = paymentEvents.filter(event => event.verified === true);
  const unverifiedEvents = paymentEvents.filter(event => event.verified !== true);
  const paymentTotals = groupedTotals(verifiedEvents, "event_type");
  const ledgerTotals = groupedTotals(ledgerEntries, "entry_type");
  const ordersById = new Map(orders.map(order => [String(order.id), order]));
  const paymentsByOrder = new Map();
  for (const event of verifiedEvents) {
    // Only successful captures represent the amount paid against an order.
    // Fees and refunds are reconciled through their own event/ledger categories.
    if (event.event_type !== "payment.succeeded") continue;
    const key = String(event.order_id);
    const bucket = paymentsByOrder.get(key) || { amount: 0n, currencies: new Set(), eventCount: 0 };
    bucket.amount += amount(event.amount_minor);
    bucket.currencies.add(String(event.currency || "UNK").trim().toUpperCase());
    bucket.eventCount += 1;
    paymentsByOrder.set(key, bucket);
  }
  const ledgerByOrder = new Map();
  for (const entry of ledgerEntries) {
    if (!entry.order_id) continue;
    const key = String(entry.order_id);
    const bucket = ledgerByOrder.get(key) || {
      currencies: new Set(), entryCount: 0, revenueAmount: 0n, revenueCurrencies: new Set(), revenueEntryCount: 0
    };
    const currency = String(entry.currency || "UNK").trim().toUpperCase();
    bucket.currencies.add(currency);
    bucket.entryCount += 1;
    if (entry.entry_type === "revenue") {
      bucket.revenueAmount += amount(entry.amount_minor);
      bucket.revenueCurrencies.add(currency);
      bucket.revenueEntryCount += 1;
    }
    ledgerByOrder.set(key, bucket);
  }
  const discrepancies = [];
  for (const [orderId, payment] of paymentsByOrder) {
    const order = ordersById.get(orderId);
    if (!order) {
      discrepancies.push({ type: "payment_order_missing", orderId });
      continue;
    }
    const orderCurrency = String(order.currency || "UNK").trim().toUpperCase();
    if (payment.currencies.size !== 1 || !payment.currencies.has(orderCurrency)) {
      discrepancies.push({ type: "payment_currency_mismatch", orderId, orderCurrency, paymentCurrencies: [...payment.currencies] });
    }
    if (payment.amount !== amount(order.total_minor)) {
      discrepancies.push({ type: "payment_amount_mismatch", orderId, orderAmountMinor: String(order.total_minor), verifiedPaymentAmountMinor: payment.amount.toString() });
    }
    const ledger = ledgerByOrder.get(orderId);
    if (!ledger || ledger.entryCount === 0) {
      discrepancies.push({ type: "verified_payment_without_ledger_entry", orderId });
    } else if (ledger.currencies.size !== 1 || !ledger.currencies.has(orderCurrency)) {
      discrepancies.push({ type: "ledger_currency_mismatch", orderId, orderCurrency, ledgerCurrencies: [...ledger.currencies] });
    }
    if (!ledger || ledger.revenueEntryCount === 0) {
      discrepancies.push({ type: "verified_payment_without_revenue_ledger_entry", orderId });
    } else {
      if (ledger.revenueCurrencies.size !== 1 || !ledger.revenueCurrencies.has(orderCurrency)) {
        discrepancies.push({ type: "revenue_ledger_currency_mismatch", orderId, orderCurrency, revenueLedgerCurrencies: [...ledger.revenueCurrencies] });
      }
      if (ledger.revenueAmount !== payment.amount) {
        discrepancies.push({
          type: "revenue_ledger_amount_mismatch", orderId,
          verifiedPaymentAmountMinor: payment.amount.toString(),
          revenueLedgerAmountMinor: ledger.revenueAmount.toString()
        });
      }
    }
  }
  for (const order of orders) {
    if (["paid", "fulfilled"].includes(order.status) && !paymentsByOrder.has(String(order.id))) {
      discrepancies.push({ type: "paid_order_without_verified_payment_event", orderId: String(order.id) });
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    counts: {
      orders: orders.length,
      paidOrFulfilledOrders: orders.filter(order => ["paid", "fulfilled"].includes(order.status)).length,
      paymentEvents: paymentEvents.length,
      verifiedFlaggedPaymentEvents: verifiedEvents.length,
      unverifiedPaymentEvents: unverifiedEvents.length,
      ledgerEntries: ledgerEntries.length,
      discrepancies: discrepancies.length,
    },
    verifiedPaymentTotalsByEventType: paymentTotals,
    ledgerTotalsByEntryType: ledgerTotals,
    ledgerNetTotalsByCurrency: netTotalsByCurrency(ledgerEntries),
    discrepancies,
    verificationNote: "Only payment_events.verified=true records are included in verified-flagged totals. This flag is not proof of provider authenticity by itself; a provider-specific signature/API verification and settlement reconciliation are required before treating any amount as realized revenue.",
  };
}
