import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/mongoose';
import User from '@/models/User';
import { signToken } from '@/lib/auth';
import { sendPasswordResetEmail } from '@/lib/emailService';
import { getTrustedAppUrl } from '@/lib/appUrl';
import { getClientIp, checkRateLimit } from '@/lib/antiSpam';

export async function POST(request) {
  try {
    const clientIp = getClientIp(request);
    if (!checkRateLimit(`forgot_ip_${clientIp}`, 5, 600000)) {
      return NextResponse.json(
        { success: false, message: 'Too many password reset requests. Please wait a few minutes.' },
        { status: 429 }
      );
    }

    await connectToDatabase();
    const { email } = await request.json();

    if (!email || !email.trim()) {
      return NextResponse.json(
        { success: false, message: 'Please enter your email address.' },
        { status: 400 }
      );
    }

    const cleanEmail = email.toLowerCase().trim();
    const user = await User.findOne({ email: cleanEmail });

    if (user) {
      const resetToken = signToken(
        {
          userId: user._id,
          email: user.email,
          purpose: 'password_reset',
        },
        '1h'
      );

      const origin = getTrustedAppUrl(request);
      const resetUrl = `${origin.replace(/\/+$/, '')}/reset-password?token=${encodeURIComponent(resetToken)}&email=${encodeURIComponent(user.email)}`;

      try {
        await sendPasswordResetEmail({
          email: user.email,
          name: user.name,
          resetUrl,
        });
      } catch (mailErr) {
        console.error('Password reset email dispatch error:', mailErr.message);
      }
    }

    return NextResponse.json({
      success: true,
      message: 'If an account matches that email address, password reset instructions have been sent to your inbox.',
    });
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error.message || 'Server error' },
      { status: 500 }
    );
  }
}
