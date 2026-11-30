import type { ProviderName } from "@/lib/env";

export interface AccountState {
  accountId: string;
  chargesEnabled: boolean;
  detailsSubmitted: boolean;
  status: "pending" | "enabled" | "restricted";
  requirements: string[];
}

export interface BankInstructions {
  clabe: string;
  bankName: string;
  reference: string;
  amountCents: number;
  amountRemainingCents: number;
  beneficiary: string;
  hostedUrl?: string;
}

/** Estado autoritativo de un intento consultado en el proveedor. */
export interface ProviderAttemptState {
  status: "open" | "processing" | "succeeded" | "failed" | "expired";
  paymentId?: string;
  chargeId?: string;
  amountReceivedCents?: number;
  amountRemainingCents?: number;
  cardFunding?: "credit" | "debit" | "prepaid" | "unknown";
  failureReason?: string;
  succeededAt?: Date;
}

export interface CashBalanceTx {
  id: string;
  type: "funded" | "applied_to_payment" | "unapplied_from_payment" | "refunded_from_payment" | "return_initiated" | "other";
  amountCents: number; // positivo = entra al saldo del cliente; negativo = sale
  paymentId?: string;
  reference?: string;
  createdAt: Date;
}

export interface ProviderRefundState {
  refundId: string;
  paymentId: string;
  amountCents: number;
  status: "pending" | "succeeded" | "failed";
  ourRefundId?: string;
}

export interface ProviderDisputeState {
  disputeId: string;
  paymentId: string;
  amountCents: number;
  status: "open" | "won" | "lost";
  reason?: string;
}

/** Evento normalizado tras verificar la firma. */
export interface VerifiedEvent {
  id: string;
  type: string;
  account: string | null;
  object: Record<string, any>;
  raw: unknown;
}

export interface PaymentProvider {
  readonly name: ProviderName;

  createConnectedAccount(m: { merchantId: string; name: string; email: string }, idemKey: string): Promise<{ accountId: string }>;
  createOnboardingLink(accountId: string, returnUrl: string, refreshUrl: string): Promise<string>;
  retrieveAccount(accountId: string): Promise<AccountState>;

  createCustomer(accountId: string, c: { saleId: string; name: string }, idemKey: string): Promise<string>;

  createCardCheckout(
    accountId: string,
    p: { attemptId: string; saleId: string; amountCents: number; description: string; successUrl: string; cancelUrl: string; expiresAt: Date },
    idemKey: string,
  ): Promise<{ sessionId: string; url: string; expiresAt: Date }>;

  createBankTransfer(
    accountId: string,
    p: { attemptId: string; saleId: string; customerId: string; amountCents: number; description: string },
    idemKey: string,
  ): Promise<{ paymentId: string; instructions: BankInstructions }>;

  getAttemptState(accountId: string, ref: { method: "card" | "spei"; sessionId?: string | null; paymentId?: string | null }): Promise<ProviderAttemptState>;

  /** Cierra un intento abierto. Devuelve el estado final (puede resultar ya pagado). */
  closeAttempt(accountId: string, ref: { method: "card" | "spei"; sessionId?: string | null; paymentId?: string | null }): Promise<ProviderAttemptState>;

  getFeeCents(accountId: string, chargeOrPaymentId: string): Promise<number | null>;

  listCashBalance(accountId: string, customerId: string): Promise<{ availableCents: number; transactions: CashBalanceTx[] }>;

  createRefund(
    accountId: string,
    p: { paymentId: string; amountCents: number; ourRefundId: string; method: "card" | "spei" },
    idemKey: string,
  ): Promise<ProviderRefundState>;
  retrieveRefund(accountId: string, refundId: string): Promise<ProviderRefundState>;
  retrieveDispute(accountId: string, disputeId: string): Promise<ProviderDisputeState>;

  /** Verifica la firma del webhook y normaliza el evento. Lanza si la firma es inválida. */
  verifyWebhook(rawBody: string, signatureHeader: string | null): VerifiedEvent;

  /** Solo sandbox: simula una transferencia SPEI entrante a la CLABE del cliente. */
  simulateBankTransfer(accountId: string, customerId: string, amountCents: number, reference?: string): Promise<void>;
}
