import Stripe from "stripe";
import { Problem, type Subscription } from "./domain.js";
import type { ControlDependencies } from "./control.js";
export function stripeBilling(
  secret: string,
  webhookSecret: string,
  price: string,
  origin: string,
): ControlDependencies["billing"] {
  const stripe = new Stripe(secret, { timeout: 10000, maxNetworkRetries: 1 });
  return {
    async customer(tenantId) {
      return (
        await stripe.customers.create({ metadata: { tenantId } }, { idempotencyKey: `tenant-${tenantId}` })
      ).id;
    },
    async checkout(customer) {
      return (
        await stripe.checkout.sessions.create(
          {
            customer,
            mode: "subscription",
            line_items: [{ price, quantity: 1 }],
            success_url: `${origin}/?billing=success`,
            cancel_url: `${origin}/?billing=canceled`,
          },
          { idempotencyKey: `checkout-${customer}-${Math.floor(Date.now() / 3600000)}` },
        )
      ).url!;
    },
    async portal(customer) {
      return (await stripe.billingPortal.sessions.create({ customer, return_url: origin })).url;
    },
    async event(body, signature) {
      let event: Stripe.Event;
      try {
        event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
      } catch {
        throw new Problem(400, "invalid_webhook_signature");
      }
      if (
        ![
          "customer.subscription.created",
          "customer.subscription.updated",
          "customer.subscription.deleted",
          "invoice.paid",
          "invoice.payment_failed",
        ].includes(event.type)
      )
        return;
      const object = event.data.object as unknown as { customer: string | { id: string }; id: string };
      const customerId = typeof object.customer === "string" ? object.customer : object.customer.id;
      return { id: event.id, customerId };
    },
    async current(customerId) {
      // Called inside the tenant transaction so concurrent webhooks cannot
      // overwrite a newer state with a previously fetched snapshot.
      const all = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 100 });
      const current =
        all.data
          .sort((a, b) => b.created - a.created)
          .find((s) => !["canceled", "incomplete_expired"].includes(s.status)) ??
        all.data.sort((a, b) => b.created - a.created)[0];
      const subscription: Subscription = {
        customerId,
        subscriptionId: current?.id,
        status: current?.status ?? "canceled",
        overdueSince: null,
      };
      return subscription;
    },
  };
}
