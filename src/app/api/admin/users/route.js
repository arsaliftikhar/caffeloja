import { NextResponse } from 'next/server';
import User from '@/models/User';
import Order from '@/models/Order';
import Commission from '@/models/Commission';
import Payout from '@/models/Payout';
import { requireAdmin } from '@/lib/adminAuth';

export async function GET(request) {
  try {
    const auth = await requireAdmin(request);
    if (auth.error) return auth.error;

    const { searchParams } = new URL(request.url);
    const userId = searchParams.get('userId');

    // Single-user detailed inspection view
    if (userId) {
      const user = await User.findById(userId)
        .select('-password -twoFactorSecret -emailVerificationToken -emailVerificationExpires')
        .lean();

      if (!user) {
        return NextResponse.json({ success: false, message: 'User not found' }, { status: 404 });
      }

      const emailRegex = user.email
        ? new RegExp(`^${user.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
        : null;

      const [orders, commissions, payouts, directReferralsCount] = await Promise.all([
        Order.find({
          $or: [
            { userId: user._id },
            ...(emailRegex ? [{ 'customer.email': emailRegex }] : []),
          ],
        })
          .sort({ createdAt: -1 })
          .limit(50)
          .lean(),
        Commission.find({ beneficiaryId: user._id }).sort({ createdAt: -1 }).limit(50).lean(),
        Payout.find({ userId: user._id }).sort({ createdAt: -1 }).limit(25).lean(),
        User.countDocuments({
          $or: [
            { sponsorId: user._id },
            ...(user.referralCode ? [{ sponsorCode: user.referralCode }] : []),
          ],
        }),
      ]);

      return NextResponse.json({
        success: true,
        user,
        orders,
        commissions,
        payouts,
        directReferralsCount,
      });
    }

    const users = await User.find({ role: { $ne: 'admin' } })
      .select('-password -twoFactorSecret -emailVerificationToken -emailVerificationExpires')
      .sort({ createdAt: -1 })
      .lean();

    return NextResponse.json({
      success: true,
      users,
      count: users.length,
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
    const { action, userId } = body;

    if (!userId) {
      return NextResponse.json({ success: false, message: 'userId is required' }, { status: 400 });
    }

    const target = await User.findById(userId);
    if (!target) {
      return NextResponse.json({ success: false, message: 'User not found' }, { status: 404 });
    }

    if (action === 'toggle_email_verification') {
      target.isEmailVerified = !target.isEmailVerified;
      await target.save();
      return NextResponse.json({
        success: true,
        message: `Email verification set to ${target.isEmailVerified ? 'Verified' : 'Pending'}.`,
        isEmailVerified: target.isEmailVerified,
      });
    }

    if (action === 'toggle_status') {
      if (target.role === 'admin') {
        return NextResponse.json(
          { success: false, message: 'Cannot suspend admin accounts here.' },
          { status: 400 }
        );
      }
      target.status = target.status === 'suspended' ? 'active' : 'suspended';
      await target.save();
      return NextResponse.json({
        success: true,
        message: `Account status updated to ${target.status}.`,
        status: target.status,
      });
    }

    return NextResponse.json({ success: false, message: 'Unsupported action' }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}

export async function PATCH(request) {
  try {
    const auth = await requireAdmin(request);
    if (auth.error) return auth.error;

    const body = await request.json();
    const { userId, role, isEmailVerified, status } = body;

    if (!userId) {
      return NextResponse.json({ success: false, message: 'userId is required' }, { status: 400 });
    }

    const updateFields = {};
    if (role && (role === 'admin' || role === 'member')) {
      updateFields.role = role;
    }
    if (typeof isEmailVerified === 'boolean') {
      updateFields.isEmailVerified = isEmailVerified;
    }
    if (status && (status === 'active' || status === 'suspended')) {
      updateFields.status = status;
    }

    const updatedUser = await User.findByIdAndUpdate(userId, { $set: updateFields }, { new: true })
      .select('-password -twoFactorSecret -emailVerificationToken -emailVerificationExpires')
      .lean();

    if (!updatedUser) {
      return NextResponse.json({ success: false, message: 'User not found' }, { status: 404 });
    }

    return NextResponse.json({
      success: true,
      message: 'User updated successfully',
      user: updatedUser,
    });
  } catch (error) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
