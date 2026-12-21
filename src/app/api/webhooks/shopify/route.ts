import { type NextRequest, NextResponse, after } from "next/server";
import { verifyShopifyWebhook } from "@/lib/shopify/client";
import { createServiceClient } from "@/lib/supabase/server";
import { logOrderEvent } from "@/lib/audit";
import type { ShopifyOrderWebhookPayload } from "@/types/database";

export const maxDuration = 60;

export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  const hmac = request.headers.get("x-shopify-hmac-sha256") || "";
  const topic = request.headers.get("x-shopify-topic") || "";

  const supabase = createServiceClient();

  // Fetch configured secrets from app_settings
  const { data: settings } = await supabase
    .from("app_settings")
    .select("shopify_webhook_secret")
    .single();

  const candidateSecrets = [
    settings?.shopify_webhook_secret,
    process.env.SHOPIFY_WEBHOOK_SECRET,
    process.env.SHOPIFY_CLIENT_SECRET,
  ].filter(Boolean) as string[];

  // Verify webhook authenticity against DB and ENV candidate secrets
  if (!verifyShopifyWebhook(rawBody, hmac, candidateSecrets)) {
    console.error("[Shopify Webhook] Invalid HMAC signature", {
      topic,
      hasHmacHeader: !!hmac,
      configuredSecretsCount: candidateSecrets.length,
      hasDbSecret: !!settings?.shopify_webhook_secret,
      hasEnvWebhookSecret: !!process.env.SHOPIFY_WEBHOOK_SECRET,
      hasEnvClientSecret: !!process.env.SHOPIFY_CLIENT_SECRET,
    });

    try {
      await supabase.from("webhook_logs").insert({
        source: "shopify",
        topic: topic || "unauthorized",
        shopify_order_id: null,
        payload: { error: "Invalid HMAC signature", hmacHeaderPresent: !!hmac },
        processed: false,
        error: "Unauthorized: Invalid HMAC signature",
      });
    } catch {
      // Do not block error response if logging fails
    }

    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let payload: ShopifyOrderWebhookPayload;

  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  // Deduplicate repeated Shopify webhook deliveries by x-shopify-webhook-id
  const webhookId = request.headers.get("x-shopify-webhook-id") || null;
  const effectiveOrderId = payload.id || (payload as any).order_id;

  if (webhookId) {
    const { data: existingWebhook } = await supabase
      .from("webhook_logs")
      .select("id, processed")
      .eq("webhook_id", webhookId)
      .eq("processed", true)
      .maybeSingle();

    if (existingWebhook) {
      return NextResponse.json({ received: true, deduplicated: true }, { status: 200 });
    }
  }

  // Log the webhook
  await supabase.from("webhook_logs").insert({
    source: "shopify",
    topic,
    webhook_id: webhookId,
    shopify_order_id: effectiveOrderId,
    payload: payload as any,
    processed: false,
  });

  // Ignore test webhook
  if (effectiveOrderId === 123456) {
    return NextResponse.json({ received: true }, { status: 200 });
  }

  // Ignore any order created before Sept 1st (BD Time)
  const minCreatedAt = new Date("2026-08-31T18:00:00Z");
  if (payload.created_at && new Date(payload.created_at) < minCreatedAt) {
    console.log(`Ignoring webhook for old order ${effectiveOrderId}`);
    return NextResponse.json({ received: true, ignored: true }, { status: 200 });
  }

  // Shopify marks a delivery failed after 5 seconds, so reply first and process afterwards.
  after(() =>
    processShopifyWebhook(topic, payload).catch((err) => console.error("Webhook processing error:", err))
  );

  return NextResponse.json({ received: true }, { status: 200 });
}

import { performFraudCheck } from "@/lib/fraud-checker";
import { handleShopifyRefundOrReturn, isShopifyExchange } from "@/lib/shopify-returns";

async function processShopifyWebhook(
  topic: string,
  payload: ShopifyOrderWebhookPayload
) {
  const supabase = createServiceClient();
  const effectiveOrderId = payload.id || (payload as any).order_id;

  try {
    switch (topic) {
      case "orders/create": {
        const isNew = await upsertOrder(supabase, payload, true);
        if (isNew) {
          await logOrderEvent(payload.id.toString(), "SYNCED", "Order imported from Shopify via webhook");
          
          await sendOrderConfirmationSMS(supabase, payload)
            .catch(e => console.error("Order SMS Error:", e));
        }
        break;
      }

      case "refunds/create": {
        if (effectiveOrderId) {
          const p = payload as any;
          const noteStr = (p.note || "").toLowerCase();
          if (p.cancelled_at || noteStr.includes("cancel")) {
            const { data: ord } = await supabase
              .from("orders")
              .update({
                internal_status: "cancelled",
                cancel_reason: p.cancel_reason || p.note || "Cancelled via Shopify",
                returned_at: null,
                return_reason: null,
              })
              .eq("shopify_order_id", effectiveOrderId)
              .select("id")
              .maybeSingle();

            if (ord) {
              await supabase.from("returns").delete().eq("order_id", ord.id);
            }
            break;
          }

          // Check if this refund is for an exchange (never treat exchanges as returns)
          if (isShopifyExchange({ payload, refundData: payload })) {
            console.log(`[Shopify Webhook] refunds/create: Exchange detected for order ${effectiveOrderId}. Skipping return creation.`);
            const { data: ord } = await supabase.from("orders").select("id, internal_status, fulfillment_status, pathao_consignment_id").eq("shopify_order_id", effectiveOrderId).maybeSingle();
            if (ord) {
              await supabase.from("returns").delete().eq("order_id", ord.id);
              if (ord.internal_status === "returned") {
                const restoredStatus = ord.pathao_consignment_id ? "dispatched" : "pending";
                await supabase.from("orders").update({
                  internal_status: restoredStatus,
                  returned_at: null,
                  return_reason: null,
                }).eq("id", ord.id);
              }
            }
            break;
          }

          await handleShopifyRefundOrReturn({
            shopifyOrderId: effectiveOrderId,
            refundData: payload,
            topic,
          });
        }
        break;
      }

      case "returns/approve":
      case "returns/create":
      case "returns/close": {
        if (effectiveOrderId) {
          // Check if this return is an exchange (never treat exchanges as returns)
          if (isShopifyExchange({ payload, refundData: payload })) {
            console.log(`[Shopify Webhook] ${topic}: Exchange detected for order ${effectiveOrderId}. Skipping return creation.`);
            const { data: ord } = await supabase.from("orders").select("id, internal_status, fulfillment_status, pathao_consignment_id").eq("shopify_order_id", effectiveOrderId).maybeSingle();
            if (ord) {
              await supabase.from("returns").delete().eq("order_id", ord.id);
              if (ord.internal_status === "returned") {
                const restoredStatus = ord.pathao_consignment_id ? "dispatched" : "pending";
                await supabase.from("orders").update({
                  internal_status: restoredStatus,
                  returned_at: null,
                  return_reason: null,
                }).eq("id", ord.id);
              }
            }
            break;
          }

          await handleShopifyRefundOrReturn({
            shopifyOrderId: effectiveOrderId,
            refundData: payload,
            topic,
          });
        }
        break;
      }

      case "orders/updated":
      case "orders/paid": {
        await upsertOrder(supabase, payload);

        const p = payload as any;
        // If the order is cancelled, ensure it stays cancelled and delete any return record
        if (p.cancelled_at) {
          const { data: ord } = await supabase
            .from("orders")
            .update({
              internal_status: "cancelled",
              cancel_reason: p.cancel_reason || "Cancelled via Shopify",
              returned_at: null,
              return_reason: null,
            })
            .eq("shopify_order_id", payload.id)
            .select("id")
            .maybeSingle();

          if (ord) {
            await supabase.from("returns").delete().eq("order_id", ord.id);
          }
          break;
        }

        // Fulfilled on Shopify but not yet dispatched here -> auto-dispatch via Pathao
        if (p.fulfillment_status === "fulfilled") {
          await autoDispatchOnShopifyFulfilled(supabase, payload);
        }

        // Check if this update represents a return/refund on Shopify
        if (
          p.financial_status === "refunded" ||
          p.financial_status === "partially_refunded" ||
          (Array.isArray(p.refunds) && p.refunds.length > 0)
        ) {
          if (isShopifyExchange({ payload: p, refundData: p })) {
            console.log(`[Shopify Webhook] orders/updated: Exchange detected for order ${payload.id}. Skipping return creation.`);
            const { data: ord } = await supabase.from("orders").select("id, internal_status, fulfillment_status, pathao_consignment_id").eq("shopify_order_id", payload.id).maybeSingle();
            if (ord) {
              await supabase.from("returns").delete().eq("order_id", ord.id);
              if (ord.internal_status === "returned") {
                const restoredStatus = ord.pathao_consignment_id ? "dispatched" : "pending";
                await supabase.from("orders").update({
                  internal_status: restoredStatus,
                  returned_at: null,
                  return_reason: null,
                }).eq("id", ord.id);
              }
            }
          } else {
            await handleShopifyRefundOrReturn({
              shopifyOrderId: payload.id,
              refundData: payload,
              topic,
            });
          }
        }
        break;
      }

      case "orders/cancelled":
        await upsertOrder(supabase, payload);
        const { data: cancelledOrd } = await supabase
          .from("orders")
          .update({
            internal_status: "cancelled",
            cancel_reason: payload.cancel_reason || "Cancelled via Shopify",
            returned_at: null,
            return_reason: null,
          })
          .eq("shopify_order_id", payload.id)
          .select("id")
          .maybeSingle();
        
        if (cancelledOrd) {
          await supabase.from("returns").delete().eq("order_id", cancelledOrd.id);
          await supabase.from("dispatches").update({
            is_cancelled: true,
            cancelled_at: payload.cancelled_at || new Date().toISOString(),
            cancel_reason: payload.cancel_reason || "Cancelled via Shopify webhook",
          }).eq("order_id", cancelledOrd.id);
        }
        
        // Await the SMS so it doesn't get cancelled by serverless termination
        await sendOrderCancelledSMS(supabase, payload).catch(e => console.error("Order Cancelled SMS Error:", e));
        break;

      case "orders/fulfilled":
        await upsertOrder(supabase, payload);
        await autoDispatchOnShopifyFulfilled(supabase, payload);
        break;

      case "fulfillments/create":
      case "fulfillments/update": {
        const p = payload as any;
        const shopifyOrderId = p.order_id || (p.order && p.order.id);
        // If tracking company is already Pathao (e.g. from our own dispatch sync), skip to prevent loops
        if ((p.tracking_company || "").toLowerCase() === "pathao") {
          console.log(`[Shopify Webhook] ${topic}: Fulfillment already tracked via Pathao for order ${shopifyOrderId}. Skipping.`);
          break;
        }

        const fulfillmentGid = p.admin_graphql_api_id || (p.id ? `gid://shopify/Fulfillment/${p.id}` : null);

        if (shopifyOrderId) {
          const { data: ord } = await supabase
            .from("orders")
            .select("id, pathao_consignment_id, pathao_tracking_url, customer_phone, shipping_address")
            .eq("shopify_order_id", shopifyOrderId)
            .maybeSingle();

          if (ord?.pathao_consignment_id && fulfillmentGid) {
            // Consignment exists! Attach Pathao carrier, tracking number and tracking URL directly to this Shopify fulfillment
            const { updateShopifyFulfillmentTracking } = await import("@/lib/shopify/client");
            const { formatPathaoTrackingUrl } = await import("@/lib/pathao/client");
            const phone = ord.customer_phone || (ord.shipping_address as any)?.phone || "";
            const trackingUrl = ord.pathao_tracking_url || formatPathaoTrackingUrl(ord.pathao_consignment_id, phone);
            try {
              await updateShopifyFulfillmentTracking({
                fulfillmentId: fulfillmentGid,
                trackingCompany: "Pathao",
                trackingNumber: ord.pathao_consignment_id,
                trackingUrl,
                notifyCustomer: true,
              });
              await supabase
                .from("orders")
                .update({
                  shopify_fulfillment_id: fulfillmentGid,
                  fulfillment_status: "fulfilled",
                })
                .eq("id", ord.id);
              await supabase
                .from("dispatches")
                .update({
                  shopify_fulfillment_id: fulfillmentGid,
                  shopify_sync_status: "synced",
                  shopify_sync_error: null,
                  last_synced_at: new Date().toISOString(),
                })
                .eq("order_id", ord.id);
              console.log(`[Shopify Webhook] ${topic}: Attached Pathao tracking ${ord.pathao_consignment_id} to fulfillment ${fulfillmentGid}`);
            } catch (attachErr: any) {
              console.error(`[Shopify Webhook] Failed to attach tracking to fulfillment ${fulfillmentGid}:`, attachErr);
            }
            break;
          }

          // Not dispatched yet -> auto-dispatch via Pathao
          await autoDispatchOnShopifyFulfilled(supabase, { id: shopifyOrderId, order_id: shopifyOrderId } as any);
        }
        break;
      }

      default:
        console.log(`[Shopify Webhook] Unhandled topic: ${topic}`);
    }

    // Mark as processed
    await supabase
      .from("webhook_logs")
      .update({ processed: true })
      .eq("shopify_order_id", effectiveOrderId)
      .eq("source", "shopify");
  } catch (err: any) {
    console.error("[Shopify Webhook] Processing error:", err);
    await supabase
      .from("webhook_logs")
      .update({ error: err.message })
      .eq("shopify_order_id", effectiveOrderId)
      .eq("source", "shopify");
  }
}

/**
 * When an order is marked fulfilled on Shopify but has no Pathao consignment,
 * dispatch it through Pathao automatically. The dispatch flow marks the order
 * as dispatched (moving it to the Dispatched section) and writes the consignment
 * id + tracking URL to both this app and Shopify.
 * The order is only ever marked "dispatched" by a successful dispatch.
 */
async function autoDispatchOnShopifyFulfilled(
  supabase: any,
  payload: ShopifyOrderWebhookPayload
) {
  const shopifyOrderId = payload.id || (payload as any).order_id;
  if (!shopifyOrderId) return;

  let { data: order } = await supabase
    .from("orders")
    .select("id, internal_status, pathao_consignment_id, pathao_delivery_status")
    .eq("shopify_order_id", shopifyOrderId)
    .maybeSingle();

  // If order is not found or has not been dispatched yet, refresh latest order details from Shopify
  // to ensure financial_status, total_outstanding, and fulfillment status are up to date
  if (!order || !order.pathao_consignment_id) {
    try {
      const { getShopifyOrder } = await import("@/lib/shopify/client");
      const fetchedOrder = await getShopifyOrder(shopifyOrderId);
      if (fetchedOrder) {
        await upsertOrder(supabase, fetchedOrder);
        const { data: reloaded } = await supabase
          .from("orders")
          .select("id, internal_status, pathao_consignment_id, pathao_delivery_status")
          .eq("shopify_order_id", shopifyOrderId)
          .maybeSingle();
        if (reloaded) {
          order = reloaded;
        }
      }
    } catch (e) {
      console.error("[Shopify Webhook] Could not fetch fresh order for auto-dispatch:", e);
    }
  }

  if (!order || order.pathao_consignment_id) return;
  if (["cancelled", "returned", "delivered", "hold"].includes(order.internal_status)) return;

  // Atomic claim so concurrent webhooks (orders/updated + orders/fulfilled + fulfillments/create) can't double-dispatch.
  // Note: pathao_delivery_status is null for new orders, so we must match null or non-Dispatching.
  const { data: claimed } = await supabase
    .from("orders")
    .update({ pathao_delivery_status: "Dispatching" })
    .eq("id", order.id)
    .is("pathao_consignment_id", null)
    .or("pathao_delivery_status.is.null,pathao_delivery_status.neq.Dispatching")
    .select("id");
  if (!claimed || claimed.length === 0) return;

  try {
    const { executeDispatchOrder } = await import("@/app/api/dispatch/route");
    const result = await executeDispatchOrder({ order_id: order.id });
    await logOrderEvent(
      order.id,
      "AUTO_DISPATCHED",
      `Auto-dispatched via Pathao after Shopify fulfillment (Consignment: ${result.consignment_id})`,
      { consignment_id: result.consignment_id, trackingUrl: result.tracking_url }
    );
  } catch (err: any) {
    console.error("[Shopify Webhook] Auto-dispatch failed:", err);
    // Release the claim and keep the order out of Dispatched
    await supabase
      .from("orders")
      .update({ pathao_delivery_status: null })
      .eq("id", order.id)
      .is("pathao_consignment_id", null);
    await logOrderEvent(
      order.id,
      "AUTO_DISPATCH_FAILED",
      `Auto-dispatch failed: ${err?.message || "unknown error"}`
    ).catch(() => {});
    throw err;
  }
}

async function upsertOrder(supabase: any, payload: ShopifyOrderWebhookPayload, isCreate = false): Promise<boolean> {
  // Check if it already exists to detect new orders
  const { data: existingOrder } = await supabase
    .from("orders")
    .select("id, internal_status, pathao_consignment_id, original_total_price, original_subtotal_price")
    .eq("shopify_order_id", payload.id)
    .maybeSingle();

  const isNew = !existingOrder;

  // Upsert customer first
  let customerId: string | null = null;
  if (payload.customer) {
    const c = payload.customer;
    const { data: customer } = await supabase
      .from("customers")
      .upsert(
        {
          shopify_customer_id: c.id,
          name: `${c.first_name} ${c.last_name}`.trim(),
          email: c.email,
          phone: c.phone,
          total_orders: c.orders_count,
          total_spent: parseFloat(c.total_spent || "0"),
          synced_at: new Date().toISOString(),
        },
        { onConflict: "shopify_customer_id" }
      )
      .select("id")
      .single();
    customerId = customer?.id || null;
  }

  const shippingAddr = payload.shipping_address;

  // Build line items preserving full product/variant identifiers
  const lineItems = payload.line_items.map((item: any) => ({
    id: item.id,
    product_id: item.product_id || null,
    variant_id: item.variant_id || null,
    title: item.title,
    quantity: item.quantity,
    current_quantity: item.current_quantity,
    price: parseFloat(item.price),
    sku: item.sku,
    variant_title: item.variant_title,
    grams: item.grams,
  }));

  const customerPhone = shippingAddr?.phone || payload.customer?.phone || payload.phone || null;
  const customerEmail = payload.email;
  const customerName = shippingAddr?.name ||
    (payload.customer
      ? `${payload.customer.first_name} ${payload.customer.last_name}`.trim()
      : "Unknown");

    let trueFulfillmentStatus = payload.fulfillment_status || null;
    
    // Fetch true fulfillment status via GraphQL only for non-create webhooks (e.g. updates)
    // On orders/create, status is newly created (unfulfilled). Never sleep or delay on webhook.
    if (!isCreate && trueFulfillmentStatus === null) {
      try {
        const { data: settings } = await supabase.from("app_settings").select("shopify_shop_domain, shopify_access_token").single();
        if (settings?.shopify_shop_domain && settings?.shopify_access_token) {
          const q = `{ order(id: "gid://shopify/Order/${payload.id}") { displayFulfillmentStatus, displayFinancialStatus, tags } }`;
          const res = await fetch(`https://${settings.shopify_shop_domain}/admin/api/2024-07/graphql.json`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": settings.shopify_access_token },
            body: JSON.stringify({ query: q })
          });
          const json = await res.json();
          if (json.data?.order?.displayFulfillmentStatus) {
            trueFulfillmentStatus = json.data.order.displayFulfillmentStatus.toLowerCase();
          }
        }
      } catch (err) {
        console.error("Failed to fetch true fulfillment status:", err);
      }
    }

    const origTotal = existingOrder?.original_total_price != null && Number(existingOrder.original_total_price) > 0
      ? Number(existingOrder.original_total_price)
      : parseFloat(payload.total_price || (payload as any).current_total_price || "0");
    const origSubtotal = existingOrder?.original_subtotal_price != null && Number(existingOrder.original_subtotal_price) > 0
      ? Number(existingOrder.original_subtotal_price)
      : parseFloat(payload.subtotal_price || (payload as any).current_subtotal_price || "0");
    const shippingCharge = Math.max(0, origTotal - origSubtotal);
    const discountAmount = parseFloat((payload as any).total_discounts || (payload as any).current_total_discounts || "0");
    const isPaidStatus = (payload.financial_status || "").toLowerCase() === "paid";
    const totalOutstanding = (payload as any).total_outstanding != null
      ? parseFloat(String((payload as any).total_outstanding))
      : null;

    let computedCodAmount = 0;
    if (isPaidStatus) {
      computedCodAmount = 0;
    } else if (totalOutstanding !== null && !isNaN(totalOutstanding)) {
      computedCodAmount = Math.max(0, totalOutstanding);
    } else {
      computedCodAmount = origTotal;
    }

    const orderPayload: any = {
      shopify_order_id: payload.id,
      shopify_order_name: payload.name,
      shopify_order_number: payload.order_number,
      customer_id: customerId,
      customer_shopify_id: payload.customer?.id || null,
      customer_name: customerName,
      customer_phone: customerPhone,
      customer_email: customerEmail,
      shipping_address: shippingAddr || null,
      line_items: lineItems,
      total_price: origTotal,
      subtotal_price: origSubtotal,
      original_total_price: origTotal,
      original_subtotal_price: origSubtotal,
      shipping_charge: shippingCharge,
      discount_amount: discountAmount,
      payment_method: isPaidStatus ? "prepaid" : (computedCodAmount < origTotal && computedCodAmount > 0 ? "partial_cod" : "cod"),
      cod_amount: computedCodAmount,
      total_tax: parseFloat(payload.total_tax || (payload as any).current_total_tax || "0"),
      currency: payload.currency || "BDT",
      financial_status: payload.financial_status,
      fulfillment_status: trueFulfillmentStatus,
      shopify_tags: payload.tags ? payload.tags.split(",").map((t: string) => t.trim()) : [],
      note: payload.note || null,
      shopify_created_at: payload.created_at,
      shopify_updated_at: payload.updated_at,
      synced_at: new Date().toISOString(),
    };

    const fs = (trueFulfillmentStatus || "").toLowerCase();
    const tagsList = payload.tags ? payload.tags.split(",").map((t: string) => t.trim().toLowerCase()) : [];
    const isShopifyHold = fs === "on_hold" || fs === "hold" || tagsList.some((t: string) => t === "hold" || t === "on hold");

    if (payload.cancelled_at) {
      orderPayload.internal_status = "cancelled";
      orderPayload.cancel_reason = payload.cancel_reason || "Cancelled via Shopify";
    } else if (isShopifyHold) {
      orderPayload.internal_status = "hold";
      orderPayload.fulfillment_status = "on_hold";
    } else if (
      !existingOrder ||
      (!["delivered", "returned", "cancelled"].includes(existingOrder.internal_status))
    ) {
      if (fs === "in_progress" || fs === "partial" || fs === "partially_fulfilled") {
        orderPayload.internal_status = "preparing";
      } else if (fs === "fulfilled") {
        // ONLY mark as dispatched if it has actually been dispatched from the Dispatch web app (has Pathao consignment)
        if (existingOrder?.pathao_consignment_id) {
          orderPayload.internal_status = "dispatched";
        } else {
          // Not dispatched via Dispatch app: keep existing status, or revert to pending if falsely marked dispatched
          orderPayload.internal_status = existingOrder?.internal_status === "dispatched"
            ? "pending"
            : (existingOrder?.internal_status || "pending");
        }
      } else if (existingOrder?.internal_status === "hold" && !isShopifyHold) {
        // Hold was released in Shopify
        orderPayload.internal_status = existingOrder.pathao_consignment_id ? "dispatched" : "pending";
      } else if (isNew) {
        orderPayload.internal_status = "pending";
      }
    }

    // If order was marked on hold, update any active dispatches row as well
    if (isShopifyHold && existingOrder?.id) {
      await supabase
        .from("dispatches")
        .update({ pathao_order_status: "Hold", updated_at: new Date().toISOString() })
        .eq("order_id", existingOrder.id)
        .not("pathao_order_status", "in", '("Delivered","Returned","Return","Paid Return","Return Completed","Cancelled")');
    }

    // Save the order record immediately to lock it in Supabase so that any concurrent
    // webhook requests or retries immediately recognize that the order already exists (isNew = false)
    await supabase.from("orders").upsert(
      orderPayload,
      { onConflict: "shopify_order_id" }
    );

  // Perform fraud check if this is a new order
  if (isNew) {
    const { data: settings } = await supabase.from("app_settings").select("fraud_check_enabled, fraudspy_api_key, mr_fraud_checker_enabled, mr_fraud_checker_api_key").single();
    
    const isFraudSpyActive = Boolean(settings?.fraud_check_enabled && settings?.fraudspy_api_key);
    const isMrFraudActive = Boolean(settings?.mr_fraud_checker_enabled && settings?.mr_fraud_checker_api_key);

    let riskScore = 0;
    let riskLevel = 'safe';
    let fraudData: any = null;
    let mrFraudData: any = null;

    if ((isFraudSpyActive || isMrFraudActive) && customerPhone) {
      // Run active providers in parallel
      const { searchFraud } = await import("@/lib/fraudspy");
      const { checkMrFraud } = await import("@/lib/mr-fraud-checker");

      const [fraudSpyResult, mrFraudResult] = await Promise.allSettled([
        isFraudSpyActive
          ? searchFraud(customerPhone, settings.fraudspy_api_key!)
          : Promise.resolve(null),
        isMrFraudActive
          ? checkMrFraud(customerPhone, settings.mr_fraud_checker_api_key!)
          : Promise.resolve(null),
      ]);

        if (fraudSpyResult.status === "fulfilled" && fraudSpyResult.value?.ok) {
          fraudData = fraudSpyResult.value;
        }
        if (mrFraudResult.status === "fulfilled" && mrFraudResult.value?.ok) {
          mrFraudData = mrFraudResult.value;
        }

        if (fraudData || mrFraudData) {
          const { analyzeCustomerRisk } = await import("@/lib/risk-analytics");

          let primaryAnalysis = fraudData?.ok
            ? analyzeCustomerRisk(fraudData)
            : analyzeCustomerRisk({
                overall: {
                  total: (mrFraudData as any).total_parcel,
                  delivered: (mrFraudData as any).success_parcel,
                  returned: (mrFraudData as any).cancel_parcel,
                  success_ratio: (mrFraudData as any).total_parcel > 0
                    ? Math.round(((mrFraudData as any).success_parcel / (mrFraudData as any).total_parcel) * 100)
                    : 0,
                },
                fraud_reports: { count: 0, risk: { level: "low", score: 0 }, reports: [] },
                ok: true,
              });

          // Blend both if both available
          if (fraudData?.ok && mrFraudData) {
            const mrAnalysis = analyzeCustomerRisk({
              overall: {
                total: (mrFraudData as any).total_parcel,
                delivered: (mrFraudData as any).success_parcel,
                returned: (mrFraudData as any).cancel_parcel,
                success_ratio: (mrFraudData as any).total_parcel > 0
                  ? Math.round(((mrFraudData as any).success_parcel / (mrFraudData as any).total_parcel) * 100)
                  : 0,
              },
              fraud_reports: { count: 0, risk: { level: "low", score: 0 }, reports: [] },
              ok: true,
            });
            const combinedScore = Math.round((primaryAnalysis.riskScore * 0.6) + (mrAnalysis.riskScore * 0.4));
            if (combinedScore > primaryAnalysis.riskScore) {
              primaryAnalysis = { ...primaryAnalysis, riskScore: combinedScore };
            }
          }

          riskLevel = primaryAnalysis.riskLevel;
          riskScore = primaryAnalysis.riskScore;
        }
      } else {
        // Internal heuristic if no API key provided
        // 1. Phone number validation (BD numbers)
        const cleanPhone = customerPhone?.replace(/\D/g, '') || "";
        if (!cleanPhone.startsWith("880") && !cleanPhone.startsWith("01")) {
          riskScore += 30; // Suspicious phone number format
        } else if (cleanPhone.length < 11) {
          riskScore += 40; // Too short
        }
        
        // 2. High order value COD
        if (orderPayload.total_price > 10000 && orderPayload.financial_status === "pending") {
          riskScore += 20; // High value COD
        }

        // 3. Return rate check against historical customer orders
        if (customerPhone) {
          const [{ count: totalCount }, { count: returnedCount }] = await Promise.all([
            supabase
              .from("orders")
              .select("id", { count: "exact" })
              .eq("customer_phone", customerPhone),
            supabase
              .from("orders")
              .select("id", { count: "exact" })
              .eq("customer_phone", customerPhone)
              .eq("internal_status", "returned")
          ]);
          
          const totalPast = totalCount || 0;
          const returnedPast = returnedCount || 0;
          const deliveredPast = Math.max(0, totalPast - returnedPast);

          if (totalPast > 0 && returnedPast > 0) {
            const { analyzeCustomerRisk } = await import("@/lib/risk-analytics");
            const internalRisk = analyzeCustomerRisk({
              total: totalPast,
              delivered: deliveredPast,
              returned: returnedPast,
            });
            riskScore += Math.round(internalRisk.riskScore * 0.7);
          }
        }

        riskScore = Math.min(riskScore, 100);
        if (riskScore >= 70) riskLevel = "fraud";
        else if (riskScore >= 35) riskLevel = "risky";
        else riskLevel = "safe";
      }

      // Update the order in database with fraud results
      await supabase.from("orders").update({
        fraud_score: riskScore,
        fraud_status: riskLevel,
        fraud_data: fraudData,
        mr_fraud_data: mrFraudData,
        fraud_risk_score: riskScore,
        fraud_risk_level: riskLevel,
      }).eq("shopify_order_id", payload.id);

      if (fraudData || mrFraudData) {
        // Build combined provider tag
        const providerParts: string[] = [];
        if (fraudData) providerParts.push("FraudSpy");
        if (mrFraudData) providerParts.push("MrFraud");
        const providerTag = providerParts.join("+") || "FraudSpy";
        const riskLabel = riskLevel === 'fraud' ? 'High Risk' : riskLevel === 'risky' ? 'Medium Risk' : 'Safe';
        const tag = `${providerTag}: ${riskLabel}`;
        const verifiedTag = providerParts.length > 1 ? "Fraud Checked" : `${providerTag} Verified`;

        const { updateShopifyCustomer, updateShopifyOrder } = await import("@/lib/shopify/client");
        const { buildFraudSpyCustomAttributes, buildFraudSpyCustomerNote } = await import("@/lib/fraud-checker");
        const { analyzeCustomerRisk } = await import("@/lib/risk-analytics");
        const riskAnalysis = fraudData ? analyzeCustomerRisk(fraudData) : null;
        const customAttributes = fraudData && riskAnalysis ? buildFraudSpyCustomAttributes(fraudData, riskAnalysis) : [];
        if ((mrFraudData as any)?.ok) {
          customAttributes.push(
            { key: "MrFraud Status", value: (mrFraudData as any).status },
            { key: "MrFraud Delivered", value: (mrFraudData as any).success_parcel.toString() },
            { key: "MrFraud Returned", value: (mrFraudData as any).cancel_parcel.toString() },
          );
        }
        const customerNote = fraudData && riskAnalysis
          ? buildFraudSpyCustomerNote(fraudData, riskAnalysis)
          : `Score: ${riskScore}/100\nMrFraud: ${(mrFraudData as any)?.status} (Del: ${(mrFraudData as any)?.success_parcel}, Ret: ${(mrFraudData as any)?.cancel_parcel})`;
        
        if (orderPayload.customer_shopify_id) {
          try {
            const { data: customerData } = await supabase.from("customers").select("shopify_tags").eq("shopify_customer_id", orderPayload.customer_shopify_id).single();
            const existingTags = customerData?.shopify_tags || [];
            const mergedTags = Array.from(new Set([...existingTags, tag, verifiedTag]));

            await updateShopifyCustomer({
              id: `gid://shopify/Customer/${orderPayload.customer_shopify_id}`,
              tags: mergedTags,
              note: customerNote,
            });
          } catch (e) {
            console.error("Failed to update Shopify customer during webhook:", e);
          }
        }

        if (orderPayload.shopify_order_id) {
          try {
            await updateShopifyOrder({
              id: `gid://shopify/Order/${orderPayload.shopify_order_id}`,
              tags: [tag, verifiedTag],
              customAttributes: customAttributes,
            });
          } catch (e) {
            console.error("Failed to update Shopify order during webhook:", e);
          }
        }
      }
    }

    return isNew;
  }

async function sendOrderConfirmationSMS(supabase: any, payload: ShopifyOrderWebhookPayload) {
  const { data: settings } = await supabase.from("app_settings").select("*").single();
  if (settings?.sms_api_key && settings.sms_auto_order_enabled && settings.sms_auto_order_template) {
    const shippingAddr = payload.shipping_address;
    const phone = shippingAddr?.phone || payload.customer?.phone || payload.phone;
    
    if (phone) {
      const { sendSMS } = await import("@/lib/sms");
      let msg = settings.sms_auto_order_template
        .replace("{{order_id}}", payload.name || payload.id.toString())
        .replace("{{customer_name}}", shippingAddr?.name || payload.customer?.first_name || "Customer");
        
      await sendSMS(phone, msg, false, `order_confirmation_${payload.id}`, {
        orderId: payload.id,
        orderName: payload.name || `#${payload.order_number || payload.id}`,
        customerName: shippingAddr?.name || payload.customer?.first_name || "Customer",
        eventType: "order",
      });
    }
  }
}

async function sendOrderCancelledSMS(supabase: any, payload: ShopifyOrderWebhookPayload) {
  const { data: settings } = await supabase.from("app_settings").select("*").single();
  if (settings?.sms_api_key && settings.sms_auto_cancelled_enabled && settings.sms_auto_cancelled_template) {
    const shippingAddr = payload.shipping_address;
    const phone = shippingAddr?.phone || payload.customer?.phone || payload.phone;
    
    if (phone) {
      const { sendSMS } = await import("@/lib/sms");
      let msg = settings.sms_auto_cancelled_template
        .replace("{{order_id}}", payload.name || payload.id.toString())
        .replace("{{customer_name}}", shippingAddr?.name || payload.customer?.first_name || "Customer");
        
      await sendSMS(phone, msg, false, `order_cancelled_${payload.id}`, {
        orderId: payload.id,
        orderName: payload.name || `#${payload.order_number || payload.id}`,
        customerName: shippingAddr?.name || payload.customer?.first_name || "Customer",
        eventType: "cancelled",
      });
    }
  }
}
