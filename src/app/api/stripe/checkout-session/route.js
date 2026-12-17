import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/mongoose';
import Order from '@/models/Order';
import Product from '@/models/Product';
import { initialProducts } from '@/data/coffeeData';
import { verifyToken } from '@/lib/auth';
import {
  isStripeConfigured,
  createStripePaymentIntent,
  retrieveStripePaymentIntent,
} from '@/lib/stripe';
import { distribute4LevelCommissions } from '@/lib/mlmEngine';
import { forwardOrderToWordPress } from '@/lib/dropshipService';
import {
  isUnitedStatesCountry,
  normalizeCustomerShipping,
  US_ONLY_SHIPPING_ERROR,
} from '@/lib/shipping';

async function resolveCanonicalOrderTotals(rawItems) {
  const catalog = await Product.find({}).lean().catch(() => []);
  const products = catalog.length > 0 ? catalog : initialProducts;
  const fallbackProduct = products[0] || initialProducts[0];

  const sanitizedItems = [];
  let subtotal = 0;

  for (const item of rawItems) {
    const qty = parseInt(item?.quantity, 10);
    if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
      throw new Error('Each item must have a valid quantity between 1 and 50.');
    }

    const matched =
      products.find(
        (p) =>
          (item?.slug && p.slug === item.slug) ||
          (item?.sku && p.sku === item.sku) ||
          (item?.id && String(p._id) === String(item.id))
      ) || fallbackProduct;

    const unitPrice = Number(matched.price);
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
      throw new Error('Invalid product pricing configuration.');
    }

    subtotal += unitPrice * qty;
    sanitizedItems.push({
      productId: matched._id || undefined,
      name: matched.name,
      price: unitPrice,
      quantity: qty,
      grind: String(item?.grind || 'Coffee Box (20 Pods)').slice(0, 80),
      imageUrl: matched.imageUrl || '/images/coffee-box-60-pods.png',
      sku: matched.sku || '20PK',
    });
  }

  subtotal = Math.round(subtotal * 100) / 100;
  const shippingFee = subtotal > 35 || subtotal === 0 ? 0 : 3.5;
  const total = Math.round((subtotal + shippingFee) * 100) / 100;

  return { sanitizedItems, subtotal, shippingFee, total };
}

export async function POST(request) {
  try {
    await connectToDatabase();
    const body = await request.json();
    const { action, orderId, paymentIntentId, cardSummary } = body;

    // -------------------------------------------------------------
    // ACTION: CONFIRM ON-PAGE STRIPE PAYMENT
    // -------------------------------------------------------------
    if (action === 'confirm_payment') {
      if (!orderId) {
        return NextResponse.json(
          { success: false, message: 'Missing orderId for payment confirmation.' },
          { status: 400 }
        );
      }

      const order = await Order.findById(orderId);
      if (!order) {
        return NextResponse.json(
          { success: false, message: 'Order not found.' },
          { status: 404 }
        );
      }

      // If already paid, return success immediately
      if (order.paymentStatus === 'paid') {
        return NextResponse.json({
          success: true,
          orderId: order._id,
          orderNumber: order.orderNumber,
          message: 'Order already confirmed.',
        });
      }

      // Verify payment with Stripe (required)
      if (!isStripeConfigured()) {
        return NextResponse.json(
          { success: false, message: 'Stripe is not configured on the server.' },
          { status: 503 }
        );
      }
      if (!paymentIntentId) {
        return NextResponse.json(
          { success: false, message: 'Missing paymentIntentId for Stripe verification.' },
          { status: 400 }
        );
      }

      if (order.stripePaymentIntentId && order.stripePaymentIntentId !== paymentIntentId) {
        return NextResponse.json(
          { success: false, message: 'PaymentIntent does not match this order.' },
          { status: 400 }
        );
      }

      const intent = await retrieveStripePaymentIntent(paymentIntentId);
      if (!intent || intent.status !== 'succeeded') {
        return NextResponse.json(
          { success: false, message: 'Payment intent verification failed with Stripe.' },
          { status: 400 }
        );
      }

      if (intent.metadata?.orderNumber && intent.metadata.orderNumber !== order.orderNumber) {
        return NextResponse.json(
          { success: false, message: 'PaymentIntent order metadata mismatch.' },
          { status: 400 }
        );
      }

      const expectedCents = Math.round((Number(order.total) || 0) * 100);
      if (Number(intent.amount_received || 0) < expectedCents) {
        return NextResponse.json(
          { success: false, message: 'Paid amount is less than order total.' },
          { status: 400 }
        );
      }

      // Atomic transition unpaid -> paid so concurrent requests cannot double-pay commissions or double-ship
      const claimedOrder = await Order.findOneAndUpdate(
        { _id: order._id, paymentStatus: { $ne: 'paid' } },
        {
          $set: {
            paymentStatus: 'paid',
            status: 'processing',
            paymentMethod: 'Stripe (Credit / Debit Card)',
            stripePaymentIntentId: paymentIntentId,
            paymentLog: {
              provider: 'stripe',
              eventType: 'payment_intent.succeeded',
              status: 'succeeded',
              transactionId: paymentIntentId,
              amount: Number(order.total) || 0,
              currency: 'usd',
              rawResponse: JSON.stringify(
                {
                  id: intent.id,
                  status: intent.status,
                  amount: intent.amount,
                  amount_received: intent.amount_received,
                  currency: intent.currency,
                  cardSummary,
                },
                null,
                2
              ),
              loggedAt: new Date(),
            },
          },
        },
        { new: true }
      );

      if (!claimedOrder) {
        return NextResponse.json({
          success: true,
          orderId: order._id,
          orderNumber: order.orderNumber,
          message: 'Order already confirmed.',
        });
      }

      // Distribute 4-Level MLM Commissions
      let commissionResult = null;
      if (claimedOrder.referralCode && !claimedOrder.commissionsDistributed) {
        commissionResult = await distribute4LevelCommissions(claimedOrder, claimedOrder.referralCode);
        if (commissionResult.success) {
          await Order.findByIdAndUpdate(claimedOrder._id, {
            $set: {
              commissionsDistributed: true,
              totalCommissionsPaid: commissionResult.totalPaid,
            },
          });
        }
      }

      // Forward order to WooCommerce Dropshipper
      const dropshipResult = await forwardOrderToWordPress(claimedOrder);

      return NextResponse.json({
        success: true,
        orderId: claimedOrder._id,
        orderNumber: claimedOrder.orderNumber,
        dropshipping: dropshipResult,
        mlmCommission: commissionResult,
      });
    }

    // -------------------------------------------------------------
    // DEFAULT: INITIALIZE ON-PAGE PAYMENT (CREATE PAYMENT INTENT)
    // -------------------------------------------------------------
    const { customer, items, referralCode } = body;

    if (!customer?.name || !customer?.email || !customer?.phone || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json(
        { success: false, message: 'Please provide complete customer details and cart items' },
        { status: 400 }
      );
    }

    if (!isUnitedStatesCountry(customer?.address?.country)) {
      return NextResponse.json(
        { success: false, message: US_ONLY_SHIPPING_ERROR },
        { status: 400 }
      );
    }

    const authHeader = request.headers.get('authorization');
    const authToken = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;
    const decodedUser = authToken ? verifyToken(authToken) : null;
    const verifiedUserId = decodedUser?.userId || null;

    const { sanitizedItems, subtotal, shippingFee, total } = await resolveCanonicalOrderTotals(items);
    const normalizedCustomer = normalizeCustomerShipping(customer);
    const orderNumber = 'CL-' + Math.floor(100000 + Math.random() * 900000);

    const resolvedOrderType = verifiedUserId ? 'standard' : 'guest';
    const resolvedIsGuest = !verifiedUserId;

    if (!isStripeConfigured()) {
      return NextResponse.json(
        { success: false, message: 'Stripe payment gateway is not configured.' },
        { status: 503 }
      );
    }

    // Create Pending Order + Stripe PaymentIntent for On-Page Card Entry
    const order = await Order.create({
      orderNumber,
      customer: normalizedCustomer,
      items: sanitizedItems,
      subtotal,
      shippingFee,
      total,
      referralCode: referralCode ? referralCode.toUpperCase().trim() : null,
      orderType: resolvedOrderType,
      isGuest: resolvedIsGuest,
      userId: verifiedUserId,
      paymentMethod: 'Stripe (Credit / Debit Card)',
      paymentStatus: 'unpaid',
      status: 'pending',
    });

    const paymentIntent = await createStripePaymentIntent({
      amount: total,
      customer: normalizedCustomer,
      orderNumber,
      referralCode,
      description: `Caffeloja Coffee Order (${orderNumber})`,
    });

    await Order.findByIdAndUpdate(order._id, {
      $set: {
        stripePaymentIntentId: paymentIntent.id,
        paymentLog: {
          provider: 'stripe',
          eventType: 'payment_intent.created',
          status: paymentIntent.status || 'requires_payment_method',
          transactionId: paymentIntent.id,
          amount: total,
          currency: 'usd',
          loggedAt: new Date(),
        },
      },
    });

    return NextResponse.json({
      success: true,
      type: 'payment_intent',
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      orderNumber: order.orderNumber,
      orderId: order._id,
    });
  } catch (error) {
    console.error('Stripe checkout error:', error);
    return NextResponse.json(
      { success: false, message: error.message || 'Payment initialization failed' },
      { status: 500 }
    );
  }
}
