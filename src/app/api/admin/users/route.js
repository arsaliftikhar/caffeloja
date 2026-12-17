import { NextResponse } from 'next/server';
import User from '@/models/User';
import { requireAdmin } from '@/lib/adminAuth';

export async function GET(request) {
  try {
    const auth = await requireAdmin(request);
    if (auth.error) return auth.error;

    const users = await User.find({ role: { $ne: 'admin' } })
      .select('-password -twoFactorSecret -emailVerificationToken')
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

export async function PATCH(request) {
  try {
    const auth = await requireAdmin(request);
    if (auth.error) return auth.error;

    const body = await request.json();
    const { userId, role, isEmailVerified } = body;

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

    const updatedUser = await User.findByIdAndUpdate(userId, { $set: updateFields }, { new: true })
      .select('-password -twoFactorSecret')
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

