import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/mongoose';
import User from '@/models/User';
import { verifyToken } from '@/lib/auth';

/**
 * Verifies Bearer JWT and ensures the requesting user has the 'admin' role in MongoDB.
 */
export async function requireAdmin(request) {
  const authHeader = request.headers.get('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return {
      error: NextResponse.json({ success: false, message: 'Unauthorized' }, { status: 401 }),
    };
  }

  const token = authHeader.split(' ')[1];
  const decoded = verifyToken(token);
  if (!decoded?.userId) {
    return {
      error: NextResponse.json({ success: false, message: 'Invalid or expired token' }, { status: 401 }),
    };
  }

  await connectToDatabase();
  const requestingUser = await User.findById(decoded.userId).select('role').lean();
  if (!requestingUser || requestingUser.role !== 'admin') {
    return {
      error: NextResponse.json(
        { success: false, message: 'Forbidden: Admin access required' },
        { status: 403 }
      ),
    };
  }

  return { userId: decoded.userId };
}
