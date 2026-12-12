// ADR-027 — money coming BACK: refunds and disputes end the paid plan they paid for.
//
// The entitlement follows the subscription (billing/entitlements.ts), and a refund or a dispute
// does not, by itself, change a subscription: Stripe keeps it `active` and bills it again next
// period. So the webhook turns a qualifying reversal into a cancellation of the subscription the
// charge paid for. The cancelled subscription it gets back is then applied exactly like any other
// subscription event (same ordering rules, same tombstone), and the `customer.subscription.deleted`
// event Stripe sends afterwards converges on the same row.
//
// What qualifies (everything else is acknowledged and logged, never retried):
//   • charge.refunded — only a FULL refund (Stripe's `refunded` flag, re-read from Stripe) of the
//     invoice for the CURRENT period (the subscription's latest invoice, or one created inside the
//     current period, such as a mid-period upgrade's proration invoice). A partial refund is a
//     goodwill credit and keeps the plan; refunding an older period's invoice does not end the
//     period the customer has paid for since.
//   • charge.dispute.created / charge.dispute.funds_withdrawn — a chargeback on ANY of the
//     subscription's charges. Inquiries (`warning_*`: no money has moved) and disputes already
//     `won`/`prevented` (a replay after the fact) end nothing.
//
// As in the webhook itself, the event payload is only the trigger: the charge, the dispute, the
// invoice and the subscription are all re-read from Stripe before anything changes. The cancel is
// skipped when the subscription has already ended, and carries an idempotency key derived from the
// event, so redeliveries and the two dispute events for one chargeback cancel at most once.
import type Stripe from 'stripe';

export const REVERSAL_EVENTS: readonly string[] = [
	'charge.refunded',
	'charge.dispute.created',
	'charge.dispute.funds_withdrawn',
];

/** Subscription statuses that are already over; nothing left to cancel. */
const ENDED_STATUSES: ReadonlySet<string> = new Set(['canceled', 'incomplete_expired']);

export type ReversalSkip =
	| 'partial-refund'
	| 'refund-of-earlier-period'
	| 'not-a-subscription-charge'
	| 'dispute-inquiry'
	| 'dispute-resolved'
	| 'subscription-gone';

export type ReversalResult =
	| { kind: 'skip'; outcome: ReversalSkip }
	| {
			kind: 'apply';
			/** The subscription as it is now (after the cancel, if one was needed). */
			subscription: Stripe.Subscription;
			/** Epoch ms the subscription state above was read. */
			fetchedAt: number;
			cancelled: boolean;
	  };

const idOf = (ref: string | { id?: string } | null | undefined): string =>
	typeof ref === 'string' ? ref : (ref?.id ?? '');

function isStripeMissing(err: unknown): boolean {
	return (err as { code?: string })?.code === 'resource_missing';
}

/** A charge is fully refunded when Stripe says so (its flag is set only once nothing is left). */
export function isFullyRefunded(
	charge: Pick<Stripe.Charge, 'refunded' | 'amount' | 'amount_refunded'>,
) {
	return charge.refunded === true || (charge.amount > 0 && charge.amount_refunded >= charge.amount);
}

/**
 * Pure: does `invoice` pay for the subscription's CURRENT period? True for the latest invoice and
 * for any invoice created at or after the current period started (proration invoices).
 */
export function isCurrentPeriodInvoice(
	subscription: Stripe.Subscription,
	invoice: Pick<Stripe.Invoice, 'id' | 'created'>,
): boolean {
	if (
		invoice.id &&
		idOf(subscription.latest_invoice as string | { id: string } | null) === invoice.id
	)
		return true;
	const item = subscription.items?.data?.[0] as { current_period_start?: number } | undefined;
	const periodStart =
		item?.current_period_start ??
		(subscription as unknown as { current_period_start?: number }).current_period_start;
	return typeof periodStart === 'number' && periodStart > 0 && invoice.created >= periodStart;
}

/**
 * The invoice a charge paid, and the subscription that invoice belongs to. Since API version
 * 2025-03-31.basil a charge no longer names its invoice; the link is the invoice payment recorded
 * against the charge's PaymentIntent.
 */
async function invoiceForCharge(
	stripe: Stripe,
	charge: Stripe.Charge,
): Promise<{ invoice: Stripe.Invoice; subscriptionId: string } | null> {
	const paymentIntent = idOf(charge.payment_intent as string | { id: string } | null);
	if (!paymentIntent) return null;
	const payments = await stripe.invoicePayments.list({
		payment: { type: 'payment_intent', payment_intent: paymentIntent },
		limit: 10,
	});
	for (const payment of payments.data) {
		const invoiceId = idOf(payment.invoice as string | { id?: string });
		if (!invoiceId) continue;
		const invoice = await stripe.invoices.retrieve(invoiceId);
		const subscriptionId = idOf(
			invoice.parent?.subscription_details?.subscription as string | { id: string } | undefined,
		);
		if (subscriptionId) return { invoice, subscriptionId };
	}
	return null;
}

/**
 * Turn a reversal event into the subscription state to apply, cancelling the subscription in
 * Stripe when the reversal qualifies and it has not ended yet.
 */
export async function resolveReversal(
	stripe: Stripe,
	stripeEvent: Stripe.Event,
): Promise<ReversalResult> {
	let chargeId: string;
	let isDispute = false;
	if (stripeEvent.type === 'charge.refunded') {
		chargeId = (stripeEvent.data.object as Stripe.Charge).id;
	} else {
		isDispute = true;
		const disputeId = (stripeEvent.data.object as Stripe.Dispute).id;
		const dispute = await stripe.disputes.retrieve(disputeId);
		if (dispute.status.startsWith('warning_')) return { kind: 'skip', outcome: 'dispute-inquiry' };
		if (dispute.status === 'won' || dispute.status === 'prevented')
			return { kind: 'skip', outcome: 'dispute-resolved' };
		chargeId = idOf(dispute.charge as string | { id: string });
	}
	if (!chargeId) return { kind: 'skip', outcome: 'not-a-subscription-charge' };

	const charge = await stripe.charges.retrieve(chargeId);
	if (!isDispute && !isFullyRefunded(charge)) return { kind: 'skip', outcome: 'partial-refund' };

	const link = await invoiceForCharge(stripe, charge);
	if (!link) return { kind: 'skip', outcome: 'not-a-subscription-charge' };

	let subscription: Stripe.Subscription;
	try {
		subscription = await stripe.subscriptions.retrieve(link.subscriptionId);
	} catch (err) {
		if (isStripeMissing(err)) return { kind: 'skip', outcome: 'subscription-gone' };
		throw err;
	}
	if (!isDispute && !isCurrentPeriodInvoice(subscription, link.invoice))
		return { kind: 'skip', outcome: 'refund-of-earlier-period' };

	if (ENDED_STATUSES.has(subscription.status)) {
		return { kind: 'apply', subscription, fetchedAt: Date.now(), cancelled: false };
	}
	const cancelled = await stripe.subscriptions.cancel(
		subscription.id,
		{
			// End it now. No credit for unused time and no final invoice: the money already went back.
			prorate: false,
			invoice_now: false,
			cancellation_details: {
				comment: `Lamplight: ${isDispute ? 'charge disputed' : 'charge fully refunded'} (${stripeEvent.id})`,
			},
		},
		{ idempotencyKey: `lamplight-reversal-cancel-${stripeEvent.id}` },
	);
	return { kind: 'apply', subscription: cancelled, fetchedAt: Date.now(), cancelled: true };
}
