import { NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import connectToDatabase from '@/lib/mongoose';
import User from '@/models/User';
import { signToken } from '@/lib/auth';
import { verifyTotpCode } from '@/lib/totp';
import { getClientIp, checkRateLimit } from '@/lib/antiSpam';

export async function POST(request) {
  try {
    const clientIp = getClientIp(request);
    if (!checkRateLimit(`login_ip_${clientIp}`, 15, 600000)) {
      return NextResponse.json(
        { success: false, message: 'Too many login attempts. Please wait 10 minutes before trying again.' },
        { status: 429 }
      );
    }

    await connectToDatabase();
    const body = await request.json();
    const { email, password, totpCode } = body;

    if (!email || !password) {
      return NextResponse.json(
        { success: false, message: 'Please provide email and password' },
        { status: 400 }
      );
    }

    const cleanEmail = email.toLowerCase().trim();
    if (!checkRateLimit(`login_email_${cleanEmail}`, 10, 600000)) {
      return NextResponse.json(
        { success: false, message: 'Too many failed login attempts for this account. Please wait 10 minutes.' },
        { status: 429 }
      );
    }

    const user = await User.findOne({ email: cleanEmail });
    if (!user) {
      return NextResponse.json(
        { success: false, message: 'Invalid email or password' },
        { status: 401 }
      );
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return NextResponse.json(
        { success: false, message: 'Invalid email or password' },
        { status: 401 }
      );
    }

    if (user.status === 'suspended') {
      return NextResponse.json(
        { success: false, message: 'Your account has been suspended. Please contact support.' },
        { status: 403 }
      );
    }

    if (user.isEmailVerified === false) {
      return NextResponse.json(
        {
          success: false,
          requiresEmailVerification: true,
          message: 'Please verify your email address before logging in. Check your inbox for the verification link.',
          email: user.email,
        },
        { status: 403 }
      );
    }

    if (user.twoFactorEnabled && user.twoFactorSecret) {
      if (!totpCode) {
        return NextResponse.json({
          success: false,
          requiresTwoFactor: true,
          message: 'Enter the 6-digit code from Google Authenticator.',
        });
      }
      const validCode = verifyTotpCode(user.twoFactorSecret, totpCode);
      if (!validCode) {
        return NextResponse.json(
          {
            success: false,
            requiresTwoFactor: true,
            message: 'Invalid Google Authenticator code. Please try again.',
          },
          { status: 401 }
        );
      }
    }

    const token = signToken({
      userId: user._id,
      email: user.email,
      role: user.role,
      referralCode: user.referralCode,
    });

    return NextResponse.json({
      success: true,
      message: 'Logged in successfully',
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        referralCode: user.referralCode,
        sponsorCode: user.sponsorCode,
        role: user.role,
        walletBalance: user.walletBalance,
        totalEarnings: user.totalEarnings,
        totalSalesVolume: user.totalSalesVolume,
        rank: user.rank,
      },
    });
  } catch (error) {
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    );
  }
}
