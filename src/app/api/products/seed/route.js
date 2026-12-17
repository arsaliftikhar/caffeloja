import { NextResponse } from 'next/server';
import Product from '@/models/Product';
import { initialProducts } from '@/data/coffeeData';
import { requireAdmin } from '@/lib/adminAuth';

export async function POST(request) {
  try {
    const auth = await requireAdmin(request);
    if (auth.error) return auth.error;

    // Remove existing products and reseed
    await Product.deleteMany({});
    const inserted = await Product.insertMany(initialProducts);

    return NextResponse.json({
      success: true,
      message: 'Database seeded successfully with artisan coffee catalog',
      count: inserted.length,
      data: inserted,
    });
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: error.message,
        message: 'Could not connect to MongoDB to seed. Please ensure your MongoDB instance is running and MONGODB_URI is set.',
      },
      { status: 500 }
    );
  }
}
