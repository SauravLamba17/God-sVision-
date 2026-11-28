import { NextRequest, NextResponse } from 'next/server';
import { stripe } from '@/lib/stripe';
import { prisma } from '@/lib/prisma';
import Stripe from 'stripe';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const body = await req.text();
  const sig = req.headers.get('stripe-signature');
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!sig || !webhookSecret) return NextResponse.json({ error: 'Missing signature' }, { status: 400 });

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, sig, webhookSecret);
  } catch (err: any) {
    console.error('[Stripe webhook] Signature check failed:', err.message);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  // Users are matched by the Stripe customer id saved at checkout — never by
  // email, which is user-typed and was case-sensitive. Each handler SETS the
  // plan (no increments), so a redelivered event is harmless.
  const setPlan = (customer: string | Stripe.Customer | Stripe.DeletedCustomer | null, plan: 'pro' | 'free') => {
    const id = typeof customer === 'string' ? customer : customer?.id;
    return id ? prisma.user.updateMany({ where: { stripeCustomerId: id }, data: { plan } }) : null;
  };
  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        const userId = session.metadata?.userId;
        // Only a completed, paid (or no-payment-needed) checkout upgrades the plan.
        const paid = session.status === 'complete' && (session.payment_status === 'paid' || session.payment_status === 'no_payment_required');
        const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id;
        if (userId && paid && customerId) {
          // The customer must be the one checkout created for this user.
          await prisma.user.updateMany({ where: { id: userId, stripeCustomerId: customerId }, data: { plan: 'pro' } });
        }
        break;
      }
      case 'customer.subscription.deleted': {
        await setPlan((event.data.object as Stripe.Subscription).customer, 'free');
        break;
      }
      case 'invoice.payment_failed': {
        await setPlan((event.data.object as Stripe.Invoice).customer, 'free');
        break;
      }
      case 'customer.subscription.updated': {
        const sub = event.data.object as Stripe.Subscription;
        await setPlan(sub.customer, sub.status === 'active' ? 'pro' : 'free');
        break;
      }
    }
  } catch (err) {
    console.error('[Stripe webhook] Handler error:', err);
    return NextResponse.json({ error: 'Webhook handler failed' }, { status: 500 });
  }

  return NextResponse.json({ received: true });
}
