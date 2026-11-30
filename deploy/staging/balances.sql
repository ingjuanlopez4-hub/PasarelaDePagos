-- Huella contable canónica para cotejar dos bases (origen vs. restaurada). Salida ordenada y determinista.
\pset format unaligned
\pset tuples_only on
\pset fieldsep '|'
SELECT 'venta', s.merchant_id, s.folio, s.commercial_status, b.current_total_cents, b.collected_cents, b.balance_cents, b.in_verification_cents
  FROM sales s JOIN sale_balances b ON b.sale_id = s.id ORDER BY s.merchant_id, s.folio;
SELECT 'comercio', merchant_id, kind, COUNT(*), SUM(gross_cents), COALESCE(SUM(fee_cents), 0)
  FROM money_movements GROUP BY merchant_id, kind ORDER BY merchant_id, kind;
SELECT 'comprobantes', merchant_id, COUNT(receipt_number), MAX(receipt_number) FROM money_movements GROUP BY merchant_id ORDER BY merchant_id;
SELECT 'incidencias', merchant_id, kind, status, COUNT(*), COALESCE(SUM(amount_cents), 0)
  FROM incidents GROUP BY merchant_id, kind, status ORDER BY merchant_id, kind, status;
SELECT 'devoluciones', merchant_id, status, COUNT(*), SUM(amount_cents) FROM refunds GROUP BY merchant_id, status ORDER BY merchant_id, status;
SELECT 'eventos', COUNT(*), COUNT(*) FILTER (WHERE processed_at IS NULL) FROM provider_events;
