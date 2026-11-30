-- Invariantes contables: cada consulta debe devolver 0 filas.
\pset format unaligned
\pset tuples_only on
SELECT 'aplicado mayor que bruto', m.id FROM money_movements m JOIN fund_applications fa ON fa.movement_id = m.id WHERE fa.amount_cents > m.gross_cents;
SELECT 'saldo negativo', sale_id FROM sale_balances WHERE balance_cents < 0;
SELECT 'mas de un intento activo', sale_id FROM payment_attempts WHERE status IN ('created','pending') GROUP BY sale_id HAVING COUNT(*) > 1;
SELECT 'intento confirmado sin movimiento', a.id FROM payment_attempts a WHERE a.status = 'confirmed' AND NOT EXISTS (SELECT 1 FROM money_movements m WHERE m.attempt_id = a.id);
SELECT 'pago sin comprobante', id FROM money_movements WHERE kind = 'payment' AND receipt_number IS NULL;
SELECT 'excedente sin incidencia', m.id FROM money_movements m LEFT JOIN fund_applications fa ON fa.movement_id = m.id
  WHERE m.kind = 'payment' AND m.gross_cents > COALESCE(fa.amount_cents, 0)
    AND NOT EXISTS (SELECT 1 FROM incidents i WHERE i.movement_id = m.id);
SELECT 'devolucion exitosa sin movimiento', r.id FROM refunds r WHERE r.status = 'succeeded' AND NOT EXISTS (SELECT 1 FROM money_movements m WHERE m.refund_id = r.id);
SELECT 'devuelto mayor que cobrado', r.movement_id FROM refunds r JOIN money_movements m ON m.id = r.movement_id WHERE r.status <> 'failed' GROUP BY r.movement_id, m.gross_cents HAVING SUM(r.amount_cents) > m.gross_cents;
SELECT 'evento sin procesar > 5 min', id FROM provider_events WHERE processed_at IS NULL AND received_at < now() - interval '5 minutes';
