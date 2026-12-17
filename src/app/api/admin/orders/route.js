import { NextResponse } from 'next/server';
import Order from '@/models/Order';
import Commission from '@/models/Commission';
import { requireAdmin } from '@/lib/adminAuth';
import { forwardOrderToWordPress } from '@/lib/dropshipService';

export async function GET(request) {
  try {
    const auth = await requireAdmin(request);
    if (auth.error) return auth.error;

    const orders = await Order.find({}).sort({ createdAt: -1 }).limit(500).lean();
    const commissions = await Commission.find({}).sort({ createdAt: -1 }).limit(500).lean();

    return NextResponse.json({
      success: true,
      orders,
      commissions,
    });
  } catch (error) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const auth = await requireAdmin(request);
    if (auth.error) return auth.error;

    const body = await request.json();
    const { action, orderId } = body;

    if (action === 'retry_dropship' && orderId) {
      const order = await Order.findById(orderId);
      if (!order) {
        return NextResponse.json({ success: false, message: 'Order not found' }, { status: 404 });
      }
      if (order.paymentStatus !== 'paid') {
        return NextResponse.json(
          {
            success: false,
            message: `Cannot dispatch order ${order.orderNumber} to dropshipping because paymentStatus is "${order.paymentStatus || 'unpaid'}".`,
          },
          { status: 400 }
        );
      }
      const result = await forwardOrderToWordPress(order);
      return NextResponse.json({
        success: Boolean(result?.success),
        message: result?.success
          ? 'Dropshipping order re-dispatched to WordPress!'
          : result?.error || 'Dropshipping dispatch failed.',
        result,
      });
    }

    return NextResponse.json({ success: false, message: 'Invalid action' }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
